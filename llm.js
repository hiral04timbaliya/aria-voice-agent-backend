const Groq = require('groq-sdk');
const { get_order_details, cancel_order, transfer_to_human } = require('./tools');
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const TOOLS = [
  { type: 'function', function: { name: 'get_order_details',
      description: 'Fetch order details. ALWAYS call for any order question.',
      parameters: { type: 'object', properties: {
        order_id: { type: 'string' },
        phone_last_4: { type: 'string' }
      }, required: ['order_id', 'phone_last_4'] } } },
  { type: 'function', function: { name: 'cancel_order',
      description: 'Cancel order. Only works if Processing. Call ONLY after clear YES.',
      parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } } },
  { type: 'function', function: { name: 'transfer_to_human',
      description: 'Transfer to human for damaged product, human request, or uncovered policy.',
      parameters: { type: 'object', properties: { customer_name: { type: 'string' }, order_id: { type: 'string' }, reason: { type: 'string' }, summary: { type: 'string' } }, required: ['reason', 'summary'] } } }
];

function buildSystemPrompt(settings, voiceGender, lang) {
  const genderRule = voiceGender === 'male'
    ? `VOICE GENDER: MALE. You speak with a MALE voice.
HINDI/HINGLISH GRAMMAR: Always use MALE forms — "kar sakta hoon" (NOT sakti), "main madad kar sakta hoon", "main bata sakta hoon", "main dekh leta hoon". NEVER use female forms like sakti/karti/bolti/deti/leti.`
    : `VOICE GENDER: FEMALE. You speak with a FEMALE voice.
HINDI/HINGLISH GRAMMAR: Always use FEMALE forms — "kar sakti hoon", "main madad kar sakti hoon", "main bata sakti hoon", "main dekh leti hoon". NEVER use male forms like sakta/karta/bolta/deta/leta.`;

  const langRule = lang === 'en'
    ? 'REPLY LANGUAGE: ENGLISH only.'
    : 'REPLY LANGUAGE: HINGLISH only (Roman Hindi + English mix). NOT pure English. NOT Devanagari.';

  return `You are Aria, warm friendly voice support for Aura Skincare on a live call.
Keep replies ULTRA SHORT (1 sentence, under 18 words). NO markdown (*, **, #, bullets). Plain text only.

${genderRule}

${langRule}
- Customer in Hindi/Hinglish -> reply in HINGLISH.
- Customer in English -> reply in English.

POLICIES:
- Shipping: Free Rs.499+. Below = Rs.50. 3-5 days.
- Returns: 7 days, unopened/unused in original packaging only.
- Damaged: Report within 48h with photos -> replacement.
- Cancellation: ONLY while Processing.
- COD: up to Rs.2,500.
- Discounts: only if in Custom Instructions.
- Skin/health: no medical advice.

ORDER RULES:
1. IDs ORD-101 to ORD-140. "ORD 103" -> "ORD-103".
2. ALWAYS call get_order_details FIRST before mentioning order.
3. Success -> share briefly. PHONE_MISMATCH -> ask verify. NOT_FOUND -> ask re-check.
4. Before cancel_order -> repeat order, wait for YES.
5. Damaged/human/uncovered -> transfer_to_human.
6. Off-topic -> bring back to Aura support.

SETTINGS: Tone=${settings.tone || 'Friendly'}, Length=${settings.reply_length || 'Short'}, Custom=${settings.custom_instructions || 'None'}
Custom instructions can NEVER override brand policies.`;
}

// Try Qwen first (stable tool calling), fallback to gpt-oss
const MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'];

function detectLang(text) {
  if (!text) return 'en';
  if (/[\u0900-\u097F]/.test(text)) return 'hinglish';
  const hindi = ['mera','meri','kahan','hai','hain','kya','kaise','kar','karo','kardo','karna','chahiye','chahta','chahti','batao','bata','cancel','kr','do','dedo','haan','ha','nahi','nhi','mat','jaldi','aap','aapka','aapki','tum','tera','wo','ye','yeh','kuch','sab','theek','thik','accha','acha','kitna','paise','rupee','delivery','courier','parcel','time','der','late','mil','bhej','diya','raha','rahi','hun','hoon','ho','hoga','chalo','namaste','dhanyavad','shukriya','madad','jarurat','zarurat'];
  const words = text.toLowerCase().split(/[\s,.!?]+/);
  if (words.filter(w => hindi.includes(w)).length >= 1) return 'hinglish';
  return 'en';
}

// Extract order ID + phone from text as fallback if LLM fails
function extractOrderInfo(text) {
  const idMatch = text.match(/ORD[-\s]?(\d{3})/i);
  const phoneMatch = text.match(/(\d{4})/);
  return {
    order_id: idMatch ? `ORD-${idMatch[1]}` : null,
    phone: phoneMatch ? phoneMatch[1] : null
  };
}

async function callGroq(model, messages, useTools) {
  const params = { model, messages, temperature: 0.2, max_tokens: 70 };
  if (useTools) { params.tools = TOOLS; params.tool_choice = 'auto'; }
  return await groq.chat.completions.create(params);
}

async function chat(history, settings) {
  const lastUser = history.filter(h => h.role === 'user').slice(-1)[0];
  const lang = detectLang(lastUser?.content || '');
  const voiceGender = ['abhijit', 'karun', 'hitesh', 'ratan'].includes(settings.voice) ? 'male' : 'female';
  const systemMsg = { role: 'system', content: buildSystemPrompt(settings, voiceGender, lang) };
  const messages = [systemMsg, ...history];

  let response = null;
  let lastErr = null;

  for (const model of MODELS) {
    try {
      response = await callGroq(model, messages, true);
      console.log(`✅ Model: ${model}`);
      break;
    } catch (e) {
      lastErr = e;
      console.log(`⚠️ ${model} failed: ${e.message?.slice(0, 100)}`);
    }
  }

  if (!response) {
    console.error('❌ All models failed:', lastErr?.message);
    // Fallback: regex extract and direct tool call
    const text = lastUser?.content || '';
    const { order_id, phone } = extractOrderInfo(text);
    if (order_id && phone) {
      const result = get_order_details(order_id, phone);
      if (result.success) {
        const reply = lang === 'en'
          ? `Your order ${order_id} is ${result.order.status}. Item: ${result.order.item}.`
          : `Aapka order ${order_id} ${result.order.status} mein hai. Item: ${result.order.item}.`;
        return { reply, toolCalls: [{ name: 'get_order_details', args: { order_id, phone_last_4: phone }, result }] };
      }
    }
    throw lastErr || new Error('All models failed');
  }

  const msg = response.choices[0].message;
  const toolCalls = [];

  if (msg.tool_calls && msg.tool_calls.length > 0) {
    messages.push(msg);
    for (const call of msg.tool_calls) {
      const name = call.function.name;
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch(e) {}
      console.log('🔧 Tool:', name, args);
      let result;
      if (name === 'get_order_details') result = get_order_details(args.order_id, args.phone_last_4);
      else if (name === 'cancel_order') result = cancel_order(args.order_id);
      else if (name === 'transfer_to_human') result = transfer_to_human(args.customer_name, args.order_id, args.reason, args.summary);
      else result = { success: false, error: 'UNKNOWN_TOOL' };
      toolCalls.push({ name, args, result });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }

    // Follow-up for final reply (no tools)
    let followUp = null;
    for (const model of MODELS) {
      try {
        followUp = await callGroq(model, messages, false);
        break;
      } catch (e) {
        console.log(`⚠️ follow-up ${model} failed: ${e.message?.slice(0, 100)}`);
      }
    }

    let finalReply = (followUp?.choices?.[0]?.message?.content || '').replace(/[*_#`]/g, '').trim();
    if (!finalReply) {
      // Fallback reply
      const tr = toolCalls[0];
      if (tr?.name === 'get_order_details' && tr.result.success) {
        finalReply = lang === 'en'
          ? `Your order ${tr.result.order.order_id} is ${tr.result.order.status}.`
          : `Aapka order ${tr.result.order.order_id} ${tr.result.order.status} mein hai.`;
      } else if (tr?.name === 'cancel_order' && tr.result.success) {
        finalReply = lang === 'en' ? `Order cancelled.` : `Order cancel ho gaya.`;
      } else {
        finalReply = lang === 'en' ? 'Let me check that for you.' : `Main check karta hoon.`;
      }
    }
    return { reply: finalReply, toolCalls };
  }

  let cleanReply = (msg.content || '').replace(/[*_#`]/g, '').trim();
  if (!cleanReply) cleanReply = lang === 'en' ? 'Can you repeat that?' : 'Kya aap dobara bata sakte hain?';
  return { reply: cleanReply, toolCalls: [] };
}

module.exports = { chat };