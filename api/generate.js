const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-omni-1.2-flash'
]);

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_GEMINI_MODEL = 'gemini-omni-1.2-flash';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const GEMINI_IMAGE_MODELS = [
  'gemini-2.5-flash-image',
  'gemini-2.0-flash-exp-image-generation'
];

const IMAGEN_MODEL = 'imagen-3.0-generate-002';

function wantsImageGeneration(promptText) {
  const t = String(promptText || '').toLowerCase();
  return /(şəkil|sekil|foto|rəsm|resm|çək|cek|yarat|hazırla.*şəkil|hazirla.*sekil|draw|generate\s*(an?\s*)?image|create\s*(an?\s*)?image|make\s*(an?\s*)?image|picture|illustration|art|restyle\s*image|edit\s*image)/i.test(
    t
  );
}

function extractUserRequestText(cleanContents) {
  for (let i = cleanContents.length - 1; i >= 0; i--) {
    const parts = cleanContents[i]?.parts || [];
    for (let j = 0; j < parts.length; j++) {
      if (typeof parts[j]?.text === 'string') {
        const match = parts[j].text.match(
          /User request:\s*([\s\S]*?)(\nSelected file:|\nNotes \/ context:|$)/i
        );
        if (match && match[1] && match[1].trim()) {
          return match[1].trim();
        }
      }
    }
  }
  return '';
}

function sanitizeContents(contents) {
  if (!Array.isArray(contents)) return [];
  return contents
    .map(function (item) {
      const parts = Array.isArray(item?.parts) ? item.parts : [];
      const cleanParts = parts
        .map(function (part) {
          if (part && typeof part.text === 'string') {
            return { text: part.text };
          }
          if (
            part &&
            part.inlineData &&
            typeof part.inlineData.mimeType === 'string' &&
            typeof part.inlineData.data === 'string' &&
            part.inlineData.data.length > 0
          ) {
            return {
              inlineData: {
                mimeType: part.inlineData.mimeType,
                data: part.inlineData.data
              }
            };
          }
          return null;
        })
        .filter(Boolean);

      if (!cleanParts.length) return null;
      return {
        role: item?.role === 'model' ? 'model' : 'user',
        parts: cleanParts
      };
    })
    .filter(Boolean);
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
    return {
      user: null,
      error: data?.msg || data?.error_description || 'Invalid session token.'
    };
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

function isTransientDemandError(message) {
  return /high demand|overloaded|temporarily unavailable|try again later|503|429/i.test(
    String(message || '')
  );
}

async function callGeminiOnce(model, cleanContents, generationConfig, apiKey) {
  const upstreamPayload = {
    contents: cleanContents,
    generationConfig: generationConfig || {
      temperature: 0.75,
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

async function callGeminiWithFallback(primaryModel, cleanContents, generationConfig, apiKey) {
  const modelsToTry = [primaryModel];
  if (FALLBACK_GEMINI_MODEL !== primaryModel) {
    modelsToTry.push(FALLBACK_GEMINI_MODEL);
  }

  let lastErr = null;
  for (let i = 0; i < modelsToTry.length; i++) {
    const m = modelsToTry[i];
    try {
      const data = await callGeminiOnce(m, cleanContents, generationConfig, apiKey);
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

function extractInlineImageFromResponse(geminiData) {
  const candidates = geminiData?.candidates || [];
  for (let i = 0; i < candidates.length; i++) {
    const parts = candidates[i]?.content?.parts || [];
    for (let j = 0; j < parts.length; j++) {
      const inline = parts[j]?.inlineData || parts[j]?.inline_data;
      if (
        inline &&
        typeof inline.data === 'string' &&
        inline.data.length > 0 &&
        String(inline.mimeType || inline.mime_type || '').startsWith('image/')
      ) {
        return {
          mimeType: inline.mimeType || inline.mime_type,
          base64: inline.data
        };
      }
    }
  }
  return null;
}

async function tryImagenPredict(promptText, apiKey) {
  const res = await fetch(
    `${GEMINI_API_BASE}/${encodeURIComponent(IMAGEN_MODEL)}:predict?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instances: [{ prompt: promptText }],
        parameters: { sampleCount: 1 }
      })
    }
  );

  const raw = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    throw new Error(parsed?.error?.message || raw || `Imagen HTTP ${res.status}`);
  }

  const pred = parsed?.predictions?.[0];
  const b64 = pred?.bytesBase64Encoded || pred?.b64_json || '';
  if (!b64) {
    throw new Error('Imagen returned no image bytes.');
  }

  return {
    mimeType: pred?.mimeType || 'image/png',
    base64: b64,
    imageModel: IMAGEN_MODEL
  };
}

async function tryGenerateImage(cleanContents, apiKey) {
  const userRequest = extractUserRequestText(cleanContents);
  const imageParts = [];
  const errors = [];

  if (userRequest) {
    imageParts.push({ text: userRequest });
  }

  for (let i = 0; i < cleanContents.length; i++) {
    const parts = cleanContents[i]?.parts || [];
    for (let j = 0; j < parts.length; j++) {
      if (
        parts[j]?.inlineData?.data &&
        String(parts[j].inlineData.mimeType || '').startsWith('image/')
      ) {
        imageParts.push({ inlineData: parts[j].inlineData });
      }
    }
  }

  if (!imageParts.length) {
    return { image: null, error: 'No image prompt found.' };
  }

  for (let i = 0; i < GEMINI_IMAGE_MODELS.length; i++) {
    const modelName = GEMINI_IMAGE_MODELS[i];
    try {
      const imgRes = await fetch(
        `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: imageParts }],
            generationConfig: {
              responseModalities: ['TEXT', 'IMAGE']
            }
          })
        }
      );

      const raw = await imgRes.text();
      let imgData = null;
      try {
        imgData = JSON.parse(raw);
      } catch {
        imgData = null;
      }

      if (!imgRes.ok) {
        errors.push(`${modelName}: ${imgData?.error?.message || raw || imgRes.status}`);
        continue;
      }

      const found = extractInlineImageFromResponse(imgData);
      if (found) {
        return { image: { ...found, imageModel: modelName }, error: null };
      }

      errors.push(`${modelName}: no image part returned`);
    } catch (e) {
      errors.push(`${modelName}: ${e?.message || 'request error'}`);
    }
  }

  if (userRequest) {
    try {
      const imagenRes = await tryImagenPredict(userRequest, apiKey);
      return { image: imagenRes, error: null };
    } catch (e) {
      errors.push(`${IMAGEN_MODEL}: ${e?.message || 'predict error'}`);
    }
  }

  return { image: null, error: errors.join(' | ') };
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
    if (!geminiKey) {
      return res.status(500).json({
        error: 'Server configuration error: GEMINI_API_KEY is missing.'
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const cleanContents = sanitizeContents(body.contents);
    if (!cleanContents.length) {
      return res.status(400).json({
        error: 'Empty request: provide a prompt, notes, or a supported file.'
      });
    }

    const usagePayload = {
      used: Number(credit.used_count) || 0,
      limit: Number(credit.limit_count) || 3,
      remaining: Math.max(0, (Number(credit.limit_count) || 3) - (Number(credit.used_count) || 0)),
      isSubscribed: Boolean(credit.is_sub)
    };

    const userReq = extractUserRequestText(cleanContents) || String(body.editInstruction || '');
    let generatedImage = null;
    let imageError = null;
    if (wantsImageGeneration(userReq)) {
      const imgResult = await tryGenerateImage(cleanContents, geminiKey);
      generatedImage = imgResult.image;
      imageError = imgResult.error;
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    const primaryGeminiModel = ALLOWED_GEMINI_MODELS.has(requestedModel)
      ? requestedModel
      : DEFAULT_GEMINI_MODEL;

    const { data: geminiData, modelUsed } = await callGeminiWithFallback(
      primaryGeminiModel,
      cleanContents,
      body.generationConfig,
      geminiKey
    );

    return res.status(200).json({
      ...geminiData,
      generatedImage: generatedImage,
      imageError: imageError,
      usage: usagePayload,
      modelUsed
    });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || 'Unexpected server error in /api/generate'
    });
  }
}