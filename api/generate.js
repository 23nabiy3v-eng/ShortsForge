const ALLOWED_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-omni-1.2-flash'
]);

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const VISUAL_EDIT_MODEL = 'gemini-omni-1.2-flash';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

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
      selectedModel: DEFAULT_MODEL,
      executionEngine: 'browser_canvas_playback',
      suggestedSpeed: wantsSpeed ? 1.75 : wantsSlow ? 0.65 : 1.0,
      reason:
        'Detected playback speed modification request; routing to structured plan + browser frame/speed engine.'
    };
  }

  if (wantsVisualAiEdit || payload.mode === 'video_editor') {
    return {
      intent: 'ai_video_edit',
      selectedModel: VISUAL_EDIT_MODEL,
      executionEngine: 'ai_visual_director',
      suggestedSpeed: 1.0,
      reason:
        'Detected visual/scene editing request; routing to multimodal/visual editing AI model.'
    };
  }

  return {
    intent: 'shorts_blueprint',
    selectedModel: DEFAULT_MODEL,
    executionEngine: 'shorts_planner',
    suggestedSpeed: 1.0,
    reason: 'Detected Shorts planning/script request; routing to Shorts blueprint model.'
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Server configuration error: GEMINI_API_KEY is missing.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const routing = detectIntent(body);
    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    const model = ALLOWED_MODELS.has(requestedModel) ? requestedModel : routing.selectedModel;

    const upstreamPayload = {
      contents: body.contents || [],
      generationConfig: body.generationConfig || {
        temperature: 0.85,
        maxOutputTokens: 8192
      }
    };

    const upstreamRes = await fetch(
      `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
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
      return res.status(upstreamRes.status).json({
        error: parsed?.error?.message || text || 'Upstream Gemini API error',
        routing
      });
    }

    return res.status(200).json({
      ...parsed,
      routing
    });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || 'Unexpected server error in /api/generate'
    });
  }
}