const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-omni-1.2-flash'
]);

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_GEMINI_MODEL = 'gemini-omni-1.2-flash';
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
      executionEngine: 'gemini_and_browser_canvas',
      suggestedSpeed: wantsSpeed ? 1.75 : wantsSlow ? 0.65 : 1.0,
      reason:
        'Gemini tailored the plan for your request and prepared browser speed/frame settings.'
    };
  }

  if (wantsVisualAiEdit || payload.mode === 'video_editor') {
    return {
      intent: 'ai_video_edit',
      provider: 'gemini',
      selectedModel: DEFAULT_GEMINI_MODEL,
      executionEngine: 'gemini_director',
      suggestedSpeed: 1.0,
      reason:
        'Gemini generated editing & creative direction tailored to your request.'
    };
  }

  return {
    intent: 'tailored_ai_task',
    provider: 'gemini',
    selectedModel: DEFAULT_GEMINI_MODEL,
    executionEngine: 'gemini_workspace',
    suggestedSpeed: 1.0,
    reason: 'Gemini tailored the response specifically to your request and notes.'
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

async function verifySupabaseUser(token, supabaseUrl, serviceOrAnonKey) {
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      apikey: serviceOrAnonKey
    }
  });

  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!res.ok || !data || !data.id) {
    return { user: null, error: data?.msg || data?.error_description || 'Invalid session token.' };
  }

  return { user: data, error: null };
}

async function consumeSupabaseCredit(supabaseUrl, serviceKey, userId, email) {
  const res = await fetch(`${supabaseUrl}/rest/v1/rpc/consume_generation_credit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + serviceKey,
      apikey: serviceKey
    },
    body: JSON.stringify({
      p_user_id: userId,
      p_email: email || null
    })
  });

  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    return {
      error: (parsed && (parsed.message || parsed.error)) || text || 'RPC credit check failed'
    };
  }

  const row = Array.isArray(parsed) ? parsed[0] : parsed;
  return { credit: row || null, error: null };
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

function isTransientDemandError(message) {
  return /high demand|overloaded|temporarily unavailable|try again later|503|429/i.test(
    String(message || '')
  );
}

async function callGeminiOnce(model, body, apiKey) {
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

async function callGeminiWithFallback(primaryModel, body, apiKey) {
  const modelsToTry = [primaryModel];
  if (FALLBACK_GEMINI_MODEL !== primaryModel) {
    modelsToTry.push(FALLBACK_GEMINI_MODEL);
  }

  let lastErr = null;
  for (let i = 0; i < modelsToTry.length; i++) {
    const m = modelsToTry[i];
    try {
      const data = await callGeminiOnce(m, body, apiKey);
      return { data, modelUsed: m };
    } catch (err) {
      lastErr = err;
      if (!isTransientDemandError(err?.message) || i === modelsToTry.length - 1) {
        throw err;
      }
    }
  }
  throw lastErr || new Error('Gemini request failed');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseServiceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const supabaseAnonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  const authApiKey = supabaseServiceKey || supabaseAnonKey;

  if (!supabaseUrl || !supabaseServiceKey || !authApiKey) {
    return res.status(500).json({
      error:
        'Server auth configuration error: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, or SUPABASE_ANON_KEY is missing.'
    });
  }

  const rawAuth = req.headers.authorization || req.headers.Authorization || '';
  const token = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({
      error: 'Authentication required. Please sign in to use AI generation.'
    });
  }

  try {
    const { user, error: userErr } = await verifySupabaseUser(token, supabaseUrl, authApiKey);
    if (userErr || !user) {
      return res.status(401).json({
        error: 'Invalid or expired session: ' + (userErr || 'Please sign in again.')
      });
    }

    const { credit, error: rpcErr } = await consumeSupabaseCredit(
      supabaseUrl,
      supabaseServiceKey,
      user.id,
      user.email || null
    );

    if (rpcErr) {
      return res.status(500).json({
        error: 'Usage check failed: ' + rpcErr
      });
    }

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

    const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
    const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();

    if (!geminiKey && !openaiKey) {
      return res.status(500).json({
        error: 'Server configuration error: neither GEMINI_API_KEY nor OPENAI_API_KEY is configured.'
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const routing = detectIntent(body);
    const promptText = getPromptFromGeminiContents(body.contents);

    const usagePayload = {
      used: Number(credit.used_count) || 0,
      limit: Number(credit.limit_count) || 3,
      remaining: Math.max(0, (Number(credit.limit_count) || 3) - (Number(credit.used_count) || 0)),
      isSubscribed: Boolean(credit.is_sub)
    };

    if (geminiKey) {
      try {
        const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
        const primaryGeminiModel = ALLOWED_GEMINI_MODELS.has(requestedModel)
          ? requestedModel
          : DEFAULT_GEMINI_MODEL;

        const { data: geminiData, modelUsed } = await callGeminiWithFallback(
          primaryGeminiModel,
          body,
          geminiKey
        );
        return res.status(200).json({
          ...geminiData,
          usage: usagePayload,
          routing: {
            ...routing,
            providerUsed: 'gemini',
            selectedModel: modelUsed
          }
        });
      } catch (geminiErr) {
        if (!openaiKey || !promptText) {
          throw geminiErr;
        }
        const openaiData = await callOpenAI(promptText, openaiKey);
        return res.status(200).json({
          ...openaiData,
          usage: usagePayload,
          routing: {
            ...routing,
            providerUsed: 'openai',
            selectedModel: OPENAI_MODEL,
            reason:
              'Gemini was temporarily busy, so OpenAI generated your tailored response.'
          }
        });
      }
    }

    const openaiData = await callOpenAI(promptText, openaiKey);
    return res.status(200).json({
      ...openaiData,
      usage: usagePayload,
      routing: {
        ...routing,
        providerUsed: 'openai',
        selectedModel: OPENAI_MODEL
      }
    });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || 'Unexpected server error in /api/generate'
    });
  }
}