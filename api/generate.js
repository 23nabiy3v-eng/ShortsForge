import { createClient } from '@supabase/supabase-js';

const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-omni-1.2-flash'
]);

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const OPENAI_MODEL = 'gpt-4o-mini';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const OPENAI_CHAT_URL = 'https://api.openai.com/v1/chat/completions';

function detectIntent(payload) {
  const instruction = String(
    payload.editInstruction || payload.instruction || payload.promptText || ''
  ).toLowerCase();

  const wantsSpeed =
    /\b(speed\s*up|faster|accelerate|time.?lapse|s[uü]r[əe]tl[əe]ndir|tez[ləe]şdir|1\.5x|2x|3x)\b/i.test(
      instruction
    );

  const wantsSlow =
    /\b(slow\s*down|slower|slow.?mo|yava[sş]lat)\b/i.test(instruction);

  const wantsVisualAiEdit =
    /\b(restyle|style|relight|lighting|color\s*grade|background|remove\s*bg|object|replace|scene|ai\s*edit|r[əe]ng|fon|s[əe]hn[əe]|d[əe]yi[sş])\b/i.test(
      instruction
    );

  if (wantsSpeed || wantsSlow) {
    return {
      intent: 'speed_adjustment',
      provider: 'gemini',
      selectedModel: DEFAULT_GEMINI_MODEL,
      executionEngine: 'browser_canvas_playback',
      suggestedSpeed: wantsSpeed ? 1.75 : wantsSlow ? 0.65 : 1.0,
      reason:
        'Detected playback speed modification request; routing to structured plan + browser frame/speed engine.'
    };
  }

  if (wantsVisualAiEdit || payload.mode === 'video_editor') {
    return {
      intent: 'ai_video_edit',
      provider: 'openai',
      selectedModel: OPENAI_MODEL,
      executionEngine: 'ai_visual_director',
      suggestedSpeed: 1.0,
      reason:
        'Detected visual/scene editing request; routing to OpenAI editing director with Gemini fallback.'
    };
  }

  return {
    intent: 'shorts_blueprint',
    provider: 'gemini',
    selectedModel: DEFAULT_GEMINI_MODEL,
    executionEngine: 'shorts_planner',
    suggestedSpeed: 1.0,
    reason: 'Detected Shorts planning/script request; routing to Shorts blueprint model.'
  };
}

function getPromptFromGeminiContents(contents) {
  if (!Array.isArray(contents)) return '';
  return contents
    .flatMap(function (item) {
      return (item && item.parts) || [];
    })
    .filter(function (part) {
      return typeof part.text === 'string';
    })
    .map(function (part) {
      return part.text;
    })
    .join('\n')
    .trim();
}

async function callOpenAI(promptText, apiKey) {
  const res = await fetch(OPENAI_CHAT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      temperature: 0.85,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You are a helpful AI assistant. When asked for JSON, return valid JSON matching the requested schema.'
        },
        {
          role: 'user',
          content: promptText
        }
      ]
    })
  });

  const raw = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = { raw };
  }

  if (!res.ok) {
    throw new Error(parsed?.error?.message || raw || 'OpenAI API error');
  }

  const contentText = parsed?.choices?.[0]?.message?.content;
  if (!contentText) {
    throw new Error('OpenAI returned an empty response.');
  }

  return {
    candidates: [
      {
        content: {
          parts: [{ text: contentText }]
        }
      }
    ]
  };
}

async function callGemini(model, body, apiKey) {
  const upstreamPayload = {
    contents: body.contents || [],
    generationConfig: body.generationConfig || {
      temperature: 0.85,
      maxOutputTokens: 8192
    }
  };

  const upstreamRes = await fetch(
    `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(upstreamPayload)
    }
  );

  const text = await upstreamRes.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }

  if (!upstreamRes.ok) {
    throw new Error(parsed?.error?.message || text || 'Upstream Gemini API error');
  }

  return parsed;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({
      error: 'Server auth configuration error: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing.'
    });
  }

  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({
      error: 'Authentication required. Please sign in to use AI generation.'
    });
  }

  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
  const user = userData?.user;
  if (userErr || !user) {
    return res.status(401).json({
      error: 'Invalid or expired session. Please sign in again.'
    });
  }

  const { data: creditRows, error: rpcErr } = await supabaseAdmin.rpc(
    'consume_generation_credit',
    {
      p_user_id: user.id,
      p_email: user.email || null
    }
  );

  if (rpcErr) {
    return res.status(500).json({
      error: 'Usage check failed: ' + rpcErr.message
    });
  }

  const credit = Array.isArray(creditRows) ? creditRows[0] : creditRows;
  if (!credit || !credit.allowed) {
    return res.status(402).json({
      error: 'Free limit of 3 generations reached. Upgrade your subscription to continue.',
      usage: {
        used: credit?.used_count ?? 3,
        limit: credit?.limit_count ?? 3,
        remaining: 0,
        isSubscribed: Boolean(credit?.is_sub)
      }
    });
  }

  const geminiKey = process.env.GEMINI_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;

  if (!geminiKey && !openaiKey) {
    return res.status(500).json({
      error: 'Server configuration error: neither GEMINI_API_KEY nor OPENAI_API_KEY is configured.'
    });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const routing = detectIntent(body);
    const promptText = getPromptFromGeminiContents(body.contents);

    const usagePayload = {
      used: credit.used_count,
      limit: credit.limit_count,
      remaining: Math.max(0, credit.limit_count - credit.used_count),
      isSubscribed: Boolean(credit.is_sub)
    };

    if (routing.provider === 'openai' && openaiKey && promptText) {
      try {
        const openaiData = await callOpenAI(promptText, openaiKey);
        return res.status(200).json({
          ...openaiData,
          usage: usagePayload,
          routing: {
            ...routing,
            providerUsed: 'openai'
          }
        });
      } catch (openaiErr) {
        if (!geminiKey) {
          return res.status(502).json({
            error: openaiErr?.message || 'OpenAI request failed',
            usage: usagePayload,
            routing
          });
        }
        routing.reason =
          'OpenAI request fell back to Gemini: ' + (openaiErr?.message || 'upstream error');
      }
    }

    if (!geminiKey) {
      return res.status(500).json({
        error: 'Server configuration error: GEMINI_API_KEY is missing for fallback.'
      });
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    const geminiModel = ALLOWED_GEMINI_MODELS.has(requestedModel)
      ? requestedModel
      : DEFAULT_GEMINI_MODEL;

    const geminiData = await callGemini(geminiModel, body, geminiKey);
    return res.status(200).json({
      ...geminiData,
      usage: usagePayload,
      routing: {
        ...routing,
        providerUsed: 'gemini',
        selectedModel: geminiModel
      }
    });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || 'Unexpected server error in /api/generate'
    });
  }
}