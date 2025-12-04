// server.js
// ForConnect AI Voice Agent – Twilio Media Streams <-> OpenAI Whisper + GPT + TTS

// ---------------------- IMPORTS ----------------------
const express = require("express");
const expressWs = require("express-ws");
const axios = require("axios");
const FormData = require("form-data");
// Biblioteka za transkodiranje µ-law <-> PCM. Mora biti verzija >= 1.0.0 u package.json.
const { mulaw, utils } = require("x-law");

const PORT = process.env.PORT || 8080;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// MODELI
const TRANSCRIBE_MODEL = "whisper-1";
const CHAT_MODEL = "gpt-4o-mini";
const TTS_MODEL = "tts-1"; // Klasični TTS, uvek daje 24kHz PCM
const VOICE = "nova";

// POČETNA PORUKA
const INITIAL_GREETING =
  "Hallo, u spreekt met de reserveringsassistent van ForConnect. Hoe kan ik u helpen?";

const SYSTEM_PROMPT =
  "Je bent een vriendelijke, professionele reserveringsassistent voor een kapperszaak in Nederland. Spreek kort, duidelijk en natuurlijk. Bevestig altijd wat je hebt begrepen.";

// ------------------- EXPRESS INIT -------------------
const app = express();
expressWs(app);

app.get("/", (req, res) => {
  res.send("ForConnect AI Voice Agent OK.");
});

// ------------------- TWIML HANDLER -------------------
app.post("/incoming-call", (req, res) => {
  // Na Fly.io koristimo fiksni URL – stabilnije od req.headers.host
  const wsUrl = "wss://forconnect-ai.fly.dev/media-stream";

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream name="forconnect-stream" url="${wsUrl}" />
  </Connect>
</Response>`;

  res.set("Content-Type", "text/xml");
  res.send(twiml);
});

// -----------------------------------------------------
//      AUDIO KONVERZIJA (µ-law 8kHz <-> PCM/WAV)
// -----------------------------------------------------

/**
 * Konvertuje µ-law Buffer (Twilio format) u WAV Buffer (za Whisper).
 */
function convertULawToWav(ulawBuffer) {
  const pcm16 = mulaw.decodeBuffer(ulawBuffer);

  const dataSize = pcm16.byteLength;
  const sampleRate = 8000;
  const channels = 1;
  const bitDepth = 16;

  const wavHeader = utils.createWavHeader(
    dataSize,
    sampleRate,
    channels,
    bitDepth
  );

  return Buffer.concat([wavHeader, pcm16]);
}

/**
 * Konvertuje PCM Buffer (24kHz, iz TTS-a) u µ-law Buffer (8kHz, za Twilio).
 */
function convertPcm24kToUlaw8k(pcmBuffer) {
  // 1. PCM Buffer u Int16Array
  const pcm16 = new Int16Array(
    pcmBuffer.buffer,
    pcmBuffer.byteOffset,
    pcmBuffer.byteLength / 2
  );

  // 2. Resamplovanje 24kHz -> 8kHz
  const resampledArr = utils.resample(
    Array.from(pcm16),
    24000,
    8000,
    16
  );

  const resampledInt16 = Int16Array.from(resampledArr);

  // 3. PCM16 -> µ-law kodiranje
  const ulawSamples = mulaw.encode(resampledInt16);

  return Buffer.from(ulawSamples);
}

/**
 * Šalje µ-law audio u malim blokovima (chunks) Twilio-u.
 */
function sendChunksToTwilio(ws, ulawBuffer) {
  const CHUNK_SIZE = 160; // ~20ms, optimalno za Twilio

  for (let i = 0; i < ulawBuffer.length; i += CHUNK_SIZE) {
    if (ws.readyState !== ws.OPEN) {
      console.warn("⚠️ WebSocket zatvoren. Prekid slanja chunkova.");
      return;
    }

    const chunk = ulawBuffer.subarray(i, i + CHUNK_SIZE);

    ws.send(
      JSON.stringify({
        event: "media",
        media: {
          payload: chunk.toString("base64"),
          track: "outbound", // VAŽNO: označavamo da je ovo audio ka Twilio-u
        },
      })
    );
  }
}

// -----------------------------------------------------
//           TTS → µ-law helper funkcija
// -----------------------------------------------------

async function sendTtsToTwilio(ws, text) {
  try {
    if (!OPENAI_API_KEY) {
      console.error("❌ OPENAI_API_KEY nije postavljen!");
      return;
    }
    console.log("🔊 Generating TTS (Nova)...");

    if (ws.readyState !== ws.OPEN) {
      console.warn("⚠️ Ne mogu poslati TTS. WebSocket zatvoren.");
      return;
    }

    const ttsResp = await axios.post(
      "https://api.openai.com/v1/audio/speech",
      {
        model: TTS_MODEL,
        voice: VOICE,
        input: text,
        response_format: "pcm", // Zahtevamo PCM za transkodiranje
      },
      {
        responseType: "arraybuffer",
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );

    const pcmBuffer = Buffer.from(ttsResp.data);

    console.log("🎚 Converting PCM → µ-law 8kHz...");
    const ulawOut = convertPcm24kToUlaw8k(pcmBuffer);

    console.log("📨 Sending TTS audio to Twilio…");
    sendChunksToTwilio(ws, ulawOut);
  } catch (err) {
    console.error("❌ TTS Error:", err?.response?.data || err);
    // NEMA više rekurzije / fallback-a, samo logujemo
  }
}

// -----------------------------------------------------
//      GLAVNA OBRADA: STT → GPT → TTS
// -----------------------------------------------------

async function processAudio(ws, ulawBuffer) {
  if (!ulawBuffer || ulawBuffer.length === 0) return;
  if (!OPENAI_API_KEY) {
    console.error("❌ OPENAI_API_KEY nije postavljen! Preskačem obradu.");
    return;
  }

  try {
    // ------------ 1) µ-law → WAV → Whisper ------------
    console.log("🎙 Preparing WAV for Whisper…");
    const wavData = convertULawToWav(ulawBuffer);

    const formData = new FormData();
    formData.append("model", TRANSCRIBE_MODEL);
    formData.append("file", wavData, {
      filename: "speech.wav",
      contentType: "audio/wav",
    });

    console.log("🎙 Sending to Whisper...");
    const sttResp = await axios.post(
      "https://api.openai.com/v1/audio/transcriptions",
      formData,
      {
        headers: {
          ...formData.getHeaders(),
          Authorization: `Bearer ${OPENAI_API_KEY}`,
        },
      }
    );

    const userText = (sttResp.data.text || "").trim();
    console.log("📝 User said:", userText);

    if (!userText) return;

    // ------------ 2) GPT odgovor ------------
    console.log("🤖 GPT thinking...");
    const chatResp = await axios.post(
      "https://api.openai.com/v1/chat/completions",
      {
        model: CHAT_MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userText },
        ],
      },
      {
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );

    const replyText =
      chatResp.data.choices[0].message.content.trim() ||
      "Sorry, ik heb u niet goed verstaan.";

    console.log("💬 AI reply:", replyText);

    // ------------ 3 & 4) TTS → Twilio ------------
    // Ne blokiramo WS – nema await
    sendTtsToTwilio(ws, replyText);
  } catch (err) {
    console.error("❌ Processing Error:", err?.response?.data || err);
    // Ne zovemo više TTS iz catch-a da ne komplikujemo situaciju
  }
}

// -----------------------------------------------------
//                 WEBSOCKET HANDLER
// -----------------------------------------------------

app.ws("/media-stream", (ws, req) => {
  console.log("🔌 Twilio WS connected");

  let chunks = [];
  // FLAG za sprečavanje istovremene obrade
  let isProcessing = false;

  ws.on("message", (msg) => {
    let data;
    try {
      data = JSON.parse(msg.toString());
    } catch (e) {
      console.error("⚠️ Failed to parse WS message", e);
      return;
    }

    if (data.event === "start") {
      console.log("▶ Stream START");
      chunks = [];
      isProcessing = false;

      // Početna poruka (bez await da ne blokira WS)
      sendTtsToTwilio(ws, INITIAL_GREETING);
    }

    if (data.event === "media" && data.media?.payload) {
      chunks.push(Buffer.from(data.media.payload, "base64"));
    }

    if (data.event === "stop") {
      if (isProcessing) return; // Ignore ako se već obrađuje
      isProcessing = true;

      console.log("⏹ Stream STOP → processing user audio (ASINHRONO) …");

      const ulawAudio = Buffer.concat(chunks);
      chunks = [];

      // POKREĆEMO OBRADU U POZADINI (BEZ 'await' za processAudio)
      processAudio(ws, ulawAudio).finally(() => {
        isProcessing = false;
      });
    }
  });

  ws.on("close", () => console.log("❎ WS closed"));
  ws.on("error", (err) => console.error("⚠️ WS error:", err));
});

// -----------------------------------------------------
//                    START SERVER
// -----------------------------------------------------

app.listen(PORT, () => {
  console.log(`🚀 AI Voice Agent running on port ${PORT}`);
  if (!OPENAI_API_KEY) {
    console.error("\n\n#####################################################");
    console.error("!!! UPOZORENJE: OPENAI_API_KEY nije postavljen u okruženju !!!");
    console.error("!!! Server radi, ali AI funkcije NEĆE raditi. !!!");
    console.error("#####################################################\n");
  }
});
