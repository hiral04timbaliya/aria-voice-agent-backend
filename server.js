require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const Groq = require('groq-sdk');
const fs = require('fs');
const path = require('path');
const { EdgeTTS } = require('node-edge-tts');
const { chat } = require('./llm');
const { loadOrders, saveOrders } = require('./tools');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const upload = multer({ storage: multer.memoryStorage() });
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const ORDERS_DEFAULT_PATH = path.join(__dirname, 'data/orders.default.json');
const CALLS_PATH = path.join(__dirname, 'data/calls.json');
const TMP_DIR = path.join(__dirname, 'tmp_tts');
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR);
const sessions = {};

function cleanForTTS(text) {
  return String(text).replace(/[*_#`~]/g, '').replace(/\s+/g, ' ').trim();
}

const VOICE_MAP = {
  anushka:  { gender: 'female', edgeHi: 'hi-IN-SwaraNeural',  edgeEn: 'en-IN-NeerjaNeural', sarvam: 'anushka' },
  manisha:  { gender: 'female', edgeHi: 'hi-IN-SwaraNeural',  edgeEn: 'en-IN-NeerjaNeural', sarvam: 'manisha' },
  vidya:    { gender: 'female', edgeHi: 'hi-IN-SwaraNeural',  edgeEn: 'en-IN-NeerjaNeural', sarvam: 'vidya' },
  abhijit:  { gender: 'male',   edgeHi: 'hi-IN-MadhurNeural', edgeEn: 'en-IN-PrabhatNeural', sarvam: 'abhijit' },
  karun:    { gender: 'male',   edgeHi: 'hi-IN-MadhurNeural', edgeEn: 'en-IN-PrabhatNeural', sarvam: 'karun' },
  hitesh:   { gender: 'male',   edgeHi: 'hi-IN-MadhurNeural', edgeEn: 'en-IN-PrabhatNeural', sarvam: 'hitesh' }
};
function getVoiceInfo(voice) { return VOICE_MAP[voice] || VOICE_MAP.anushka; }

async function edgeTTSSpeak(text, edgeVoice, rate = '+0%') {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const outFile = path.join(TMP_DIR, `tts_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`);
      const tts = new EdgeTTS({
        voice: edgeVoice,
        lang: edgeVoice.startsWith('hi') ? 'hi-IN' : 'en-IN',
        outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
        rate: rate,
        saveSubtitles: false
      });
      await tts.ttsPromise(text, outFile);
      const buf = fs.readFileSync(outFile);
      const base64 = buf.toString('base64');
      fs.unlinkSync(outFile);
      return base64;
    } catch (e) {
      lastErr = e;
      console.log(`⚠️ edge-tts attempt ${attempt+1} failed:`, e.message);
      await new Promise(r => setTimeout(r, 300));
    }
  }
  throw lastErr;
}

// Sarvam fallback TTS (clear Hindi female/male)
async function sarvamTTSSpeak(text, speaker) {
  const r = await fetch('https://api.sarvam.ai/text-to-speech', {
    method: 'POST',
    headers: {
      'api-subscription-key': process.env.SARVAM_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      inputs: [text],
      target_language_code: 'hi-IN',
      speaker: speaker,
      pitch: 0, pace: 1.0, loudness: 1.4,
      speech_sample_rate: 22050,
      enable_preprocessing: true,
      model: 'bulbul:v2'
    })
  });
  const data = await r.json();
  if (data.audios && data.audios[0]) return data.audios[0];
  throw new Error('Sarvam TTS failed');
}

app.post('/api/stt', upload.single('audio'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No audio file received.' });
    const mode = req.body.language || 'hinglish';
    let langParam = 'hi';
    if (mode === 'en') langParam = 'en';
    const transcription = await groq.audio.transcriptions.create({
      file: new File([req.file.buffer], 'audio.webm', { type: req.file.mimetype }),
      model: 'whisper-large-v3',
      language: langParam,
      prompt: 'Customer service call for Aura Skincare. Hinglish order conversation. Words: order, cancel, return, delivery, ORD-103, phone, Hinglish, skincare, madad, kahan hai.',
      response_format: 'json'
    });
    console.log('📝 STT:', JSON.stringify(transcription.text));
    res.json({ text: transcription.text });
  } catch (e) {
    console.error('STT err:', e.message);
    res.status(500).json({ error: 'STT failed', detail: e.message });
  }
});

app.post('/api/chat', async (req, res) => {
  try {
    const { call_id, text, settings } = req.body;
    if (!call_id || !text) return res.status(400).json({ error: 'call_id and text required.' });
    if (!sessions[call_id]) sessions[call_id] = { history: [], tools: [] };
    const s = sessions[call_id];
    s.history.push({ role: 'user', content: text });
    const start = Date.now();
    const { reply, toolCalls } = await chat(s.history, settings || {});
    const responseTime = Date.now() - start;
    s.history.push({ role: 'assistant', content: reply });
    s.tools.push(...toolCalls);
    console.log('⏱️ Chat:', responseTime, 'ms | reply:', reply?.slice(0, 80));
    res.json({ reply, toolCalls, responseTime });
  } catch (e) {
    console.error('❌ Chat err:', e.message);
    res.status(500).json({ error: 'Chat failed', detail: e.message });
  }
});

app.post('/api/tts', async (req, res) => {
  const { text, language, voice } = req.body;
  const cleanText = cleanForTTS(text);
  const info = getVoiceInfo(voice);
  const isEnglish = language === 'en';
  const edgeVoice = isEnglish ? info.edgeEn : info.edgeHi;

  console.log('🎵 TTS:', { voice, gender: info.gender, edgeVoice });

  // 1st try edge-tts
  try {
    const base64 = await edgeTTSSpeak(cleanText, edgeVoice, '+0%');
    console.log('✅ edge-tts:', edgeVoice);
    return res.json({
      audio_base64: base64, provider: 'edge-tts',
      speaker: edgeVoice, voice_gender: info.gender, mime: 'audio/mpeg'
    });
  } catch (e) {
    console.error('edge-tts failed:', e.message);
  }

  // 2nd try Sarvam (backup — clear Hindi)
  try {
    const base64 = await sarvamTTSSpeak(cleanText, info.sarvam);
    console.log('✅ Sarvam fallback:', info.sarvam);
    return res.json({
      audio_base64: base64, provider: 'sarvam',
      speaker: info.sarvam, voice_gender: info.gender, mime: 'audio/wav'
    });
  } catch (e) {
    console.error('Sarvam failed:', e.message);
  }

  // 3rd try Browser fallback
  res.json({ audio_base64: null, provider: 'browser', voice_gender: info.gender });
});

app.get('/api/orders', (req, res) => res.json(loadOrders()));
app.post('/api/orders/reset', (req, res) => {
  const defaults = JSON.parse(fs.readFileSync(ORDERS_DEFAULT_PATH, 'utf-8'));
  saveOrders(defaults);
  res.json({ message: 'Demo data reset.' });
});

app.get('/api/calls', (req, res) => {
  if (!fs.existsSync(CALLS_PATH)) return res.json([]);
  res.json(JSON.parse(fs.readFileSync(CALLS_PATH, 'utf-8')));
});
app.post('/api/calls', (req, res) => {
  const calls = fs.existsSync(CALLS_PATH) ? JSON.parse(fs.readFileSync(CALLS_PATH, 'utf-8')) : [];
  calls.push(req.body);
  fs.writeFileSync(CALLS_PATH, JSON.stringify(calls, null, 2));
  res.json({ message: 'Call saved.' });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`✅ Backend running on http://localhost:5000`));
