const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_GEMINI_MODEL = 'gemini-omni-1.2-flash';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const GEMINI_IMAGE_MODELS = [
  'gemini-2.5-flash-image',
  'gemini-2.0-flash-exp-image-generation'
];

function detectTaskType(promptText, requestedMode, hasImageFile, hasDocFile) {
  const mode = String(requestedMode || '').trim().toLowerCase();
  if (mode === 'video' || mode === 'image' || mode === 'pdf' || mode === 'vision' || mode === 'text') {
    return mode;
  }

  const t = String(promptText || '').toLowerCase();
  const isVideo =
    /(video\s*(yarat|hazırla|hazirla|düzəlt|duzelt|çək|cek)|animasiya|generate\s*(a\s*)?video|create\s*(a\s*)?video|make\s*(a\s*)?video|text.to.video)/i.test(
      t
    );
  if (isVideo) return 'video';

  const isImage =
    /(şəkil|sekil|foto|rəsm|resm|çək|cek|yarat|hazırla.*şəkil|hazirla.*sekil|draw|generate\s*(an?\s*)?image|create\s*(an?\s*)?image|make\s*(an?\s*)?image|picture|illustration|art|restyle\s*image|edit\s*image)/i.test(
      t
    );
  if (isImage) return 'image';

  if (hasImageFile) return 'vision';
  if (hasDocFile) return 'pdf';
  return 'text';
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
    .map((item) => {
      const parts = Array.isArray(item?.parts) ? item.parts : [];
      const cleanParts = parts
        .map((part) => {
          if (part && typeof part.text === 'string') return { text: part.text };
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
  const data = await res.json().catch(() => null);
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
    body: JSON.stringify({ p_user_id: userId, p_email: email || null })
  });
  const parsed = await res.json().catch(() => null);
  if (!res.ok) {
    return { error: (parsed && (parsed.message || parsed.error)) || 'RPC credit check failed' };
  }
  const row = Array.isArray(parsed) ? parsed[0] : parsed;
  return { credit: row || null, error: null };
}

async function fetchImageAsBase64(imageUrl, fallbackMime) {
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) {
    throw new Error(`Image download failed (${imgRes.status})`);
  }
  const arr = await imgRes.arrayBuffer();
  const base64 = Buffer.from(arr).toString('base64');
  const mimeType = imgRes.headers.get('content-type') || fallbackMime || 'image/jpeg';
  if (!base64 || base64.length < 100) {
    throw new Error('Empty image data returned.');
  }
  return { mimeType, base64 };
}

// 1. Şəkil Routeri: Pollinations -> fal.ai (FLUX) -> Gemini Image
async function routeImageGeneration(promptText, geminiKey) {
  const errors = [];
  const pollinationsKey = String(process.env.POLLINATIONS_API_KEY || '').trim();
  const falKey = String(process.env.FAL_KEY || '').trim();
  const safePrompt = promptText || 'Clean modern editorial illustration on a bright studio background';

  if (pollinationsKey) {
    try {
      const url = `https://gen.pollinations.ai/image/${encodeURIComponent(safePrompt)}?model=flux&width=1024&height=1024&nologo=true`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${pollinationsKey}` }
      });
      if (res.ok) {
        const arrayBuf = await res.arrayBuffer();
        const base64 = Buffer.from(arrayBuf).toString('base64');
        const mimeType = res.headers.get('content-type') || 'image/jpeg';
        if (base64.length > 100) {
          return { image: { mimeType, base64, provider: 'Pollinations (Flux)' }, error: null };
        }
      }
      errors.push(`Pollinations HTTP ${res.status}`);
    } catch (e) {
      errors.push(`Pollinations: ${e.message}`);
    }
  }

  if (falKey) {
    try {
      const res = await fetch('https://fal.run/fal-ai/flux/schnell', {
        method: 'POST',
        headers: {
          Authorization: `Key ${falKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          prompt: safePrompt,
          image_size: 'square_hd',
          num_images: 1
        })
      });
      const data = await res.json().catch(() => null);
      const url = data?.images?.[0]?.url;
      if (res.ok && url) {
        const downloaded = await fetchImageAsBase64(url, data.images[0].content_type || 'image/jpeg');
        return {
          image: { ...downloaded, provider: 'fal.ai (FLUX Schnell)' },
          error: null
        };
      }
      errors.push(`fal.ai flux: ${data?.detail || data?.message || res.status}`);
    } catch (e) {
      errors.push(`fal.ai flux: ${e.message}`);
    }
  }

  if (geminiKey) {
    for (const modelName of GEMINI_IMAGE_MODELS) {
      try {
        const imgRes = await fetch(
          `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: safePrompt }] }],
              generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
            })
          }
        );
        const imgData = await imgRes.json().catch(() => null);
        if (imgRes.ok) {
          const parts = imgData?.candidates?.[0]?.content?.parts || [];
          const inline = parts.find((p) => p?.inlineData?.data || p?.inline_data?.data);
          const dataObj = inline?.inlineData || inline?.inline_data;
          if (dataObj?.data) {
            return {
              image: {
                mimeType: dataObj.mimeType || dataObj.mime_type || 'image/png',
                base64: dataObj.data,
                provider: modelName
              },
              error: null
            };
          }
        } else {
          errors.push(`${modelName}: Quota/Limit (${imgRes.status})`);
        }
      } catch (e) {
        errors.push(`${modelName}: ${e.message}`);
      }
    }
  }

  return {
    image: null,
    error: errors.length
      ? `Şəkil API-lərində cavab alınmadı (${errors.join(' | ')}). Əvəzində hazır şəkil promptu və konsepti təqdim olundu.`
      : 'Şəkil API açarı tapılmadı, əvəzində hazır şəkil promptu və konsepti təqdim olundu.'
  };
}

// 2. Video Routeri: fal.ai (LTX Video)
async function routeVideoGeneration(promptText) {
  const falKey = String(process.env.FAL_KEY || '').trim();
  const safePrompt = promptText || 'Smooth cinematic camera motion in a clean modern studio';

  if (!falKey) {
    return {
      videoUrl: null,
      error: 'FAL_KEY tapılmadı. Video yaratmaq üçün Vercel-də FAL_KEY əlavə edin (əvəzində video ssenarisi hazırlandı).'
    };
  }

  try {
    const res = await fetch('https://fal.run/fal-ai/ltx-video', {
      method: 'POST',
      headers: {
        Authorization: `Key ${falKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ prompt: safePrompt })
    });
    const data = await res.json().catch(() => null);
    const videoUrl = data?.video?.url || data?.output?.url || null;
    if (res.ok && videoUrl) {
      return { videoUrl, provider: 'fal.ai (LTX Video)', error: null };
    }
    return {
      videoUrl: null,
      error: `fal.ai video cavabı: ${data?.detail || data?.message || `HTTP ${res.status}`}`
    };
  } catch (e) {
    return { videoUrl: null, error: `fal.ai video xətası: ${e.message}` };
  }
}

async function callGeminiText(cleanContents, generationConfig, apiKey) {
  const models = [DEFAULT_GEMINI_MODEL, FALLBACK_GEMINI_MODEL];
  let lastErr = null;

  for (const model of models) {
    try {
      const upstreamRes = await fetch(
        `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: cleanContents,
            generationConfig: generationConfig || { temperature: 0.75, maxOutputTokens: 8192 }
          })
        }
      );
      const parsed = await upstreamRes.json().catch(() => null);
      if (upstreamRes.ok && parsed) {
        return { data: parsed, modelUsed: model };
      }
      lastErr = new Error(parsed?.error?.message || `Gemini HTTP ${upstreamRes.status}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Gemini request failed');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

  const supabaseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseServiceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const supabaseAnonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  const authApiKey = supabaseServiceKey || supabaseAnonKey;

  if (!supabaseUrl || !supabaseServiceKey || !authApiKey) {
    return res.status(500).json({ error: 'Server auth configuration error.' });
  }

  const rawAuth = req.headers.authorization || req.headers.Authorization || '';
  const token = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Authentication required. Please sign in.' });

  try {
    const { user, error: userErr } = await verifySupabaseUser(token, supabaseUrl, authApiKey);
    if (userErr || !user) return res.status(401).json({ error: 'Invalid session.' });

    const { credit, error: rpcErr } = await consumeSupabaseCredit(
      supabaseUrl,
      supabaseServiceKey,
      user.id,
      user.email || null
    );
    if (rpcErr) return res.status(500).json({ error: 'Usage check failed: ' + rpcErr });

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
    if (!geminiKey) return res.status(500).json({ error: 'GEMINI_API_KEY is missing.' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const cleanContents = sanitizeContents(body.contents);
    if (!cleanContents.length) return res.status(400).json({ error: 'Empty request.' });

    const hasImageFile = cleanContents.some((item) =>
      (item.parts || []).some(
        (p) => p?.inlineData?.mimeType && String(p.inlineData.mimeType).startsWith('image/')
      )
    );
    const hasDocFile = cleanContents.some((item) =>
      (item.parts || []).some(
        (p) => p?.inlineData?.mimeType === 'application/pdf'
      )
    );

    const userReq = extractUserRequestText(cleanContents) || String(body.editInstruction || '');
    const taskType = detectTaskType(userReq, body.mode, hasImageFile, hasDocFile);

    let generatedImage = null;
    let generatedVideoUrl = null;
    let mediaNotice = null;
    let routedProvider = 'Gemini';

    if (taskType === 'image') {
      const imgRes = await routeImageGeneration(userReq, geminiKey);
      generatedImage = imgRes.image;
      mediaNotice = imgRes.error;
      if (generatedImage) routedProvider = generatedImage.provider;
    } else if (taskType === 'video') {
      const vidRes = await routeVideoGeneration(userReq);
      generatedVideoUrl = vidRes.videoUrl;
      mediaNotice = vidRes.error;
      if (generatedVideoUrl) routedProvider = vidRes.provider;
    }

    const { data: geminiData, modelUsed } = await callGeminiText(
      cleanContents,
      body.generationConfig,
      geminiKey
    );

    return res.status(200).json({
      ...geminiData,
      taskType,
      routedProvider,
      generatedImage,
      generatedVideoUrl,
      imageError: mediaNotice,
      usage: {
        used: Number(credit.used_count) || 0,
        limit: Number(credit.limit_count) || 3,
        remaining: Math.max(0, (Number(credit.limit_count) || 3) - (Number(credit.used_count) || 0)),
        isSubscribed: Boolean(credit.is_sub)
      },
      modelUsed
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Unexpected server error' });
  }
}