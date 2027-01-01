/* ComfyUI Ref Picker & Character Instagram (v2.0.0)
 * TauriTavern / SillyTavern Third-Party Extension
 *
 * Key fixes in v2.0.0:
 * - Fixes the "only changed the hijab / didn't move pose or expression" bug:
 *   * `New Scene` mode (default) omits `vae` on `TextEncodeQwenImage21`, enabling
 *     Qwen-Image 2.1's `keep_vision=True` mode so Qwen3-VL passes her face & glasses
 *     without pixel-locking the old pose, expression, framing, or background.
 *   * `In-Place Edit` mode wires `vae` for strict pixel-locked edits with imperative work-order prompts.
 *   * `High Detail` mode bypasses the 8-step Turbo LoRA (20 steps, CFG 3.5) for sharper expressions & glasses.
 *   * Uses `generateRaw` with an explicit non-empty system+user prompt first (fixes Chutes `messages: []` error).
 *   * Expression quick-chips + hard age-word stripping + strict face & glasses preservation.
 *
 * New Instagram experience (`CharGram`):
 * - Home Feed: Stories ring + vertical Posts with likes, captions, comments, AI comment replies, Share-to-Chat.
 * - Profile: Avatar (with Story ring), floating Status Note bubble, editable bio/handle/followers, 3-column grid.
 * - Studio: ONE unified place to pick 1–3 saved reference images (with Lasso/Crop/Resize), dictate post/story
 *   ideas, pick Post (4:5) / Square (1:1) / Story (9:16), pick expression, generate image + Gemma 4 caption,
 *   and decide whether to Publish to Posts, Publish to Story, Send to Chat, or keep/discard as Draft.
 * - Autonomous mode: Option for Gemma 4 to update her Status Note or post a Story/Post while chatting
 *   (either saved as a Draft for your approval or auto-published).
 */

const EXT_KEY = 'comfy_ref_picker';
const DB_NAME = 'comfy_ref_picker_db';
const DB_VERSION = 2;
const DB_STORE_IMAGES = 'images';
const DB_STORE_IG = 'ig_data';
const MAX_REFS = 3;

const FORMAT_PRESETS = {
    post: { label: 'Post 4:5', width: 896, height: 1120 },
    square: { label: 'Square 1:1', width: 1024, height: 1024 },
    story: { label: 'Story 9:16', width: 768, height: 1344 },
};

const EXPRESSION_CHIPS = [
    { id: '', label: 'Auto' },
    { id: 'warm genuine smile looking directly at the camera with slightly crinkled smiling eyes', label: 'Warm Smile' },
    { id: 'wide joyful open-mouth laugh with eyes happily squinted and head tilted slightly back', label: 'Big Laugh' },
    { id: 'soft shy half-smile glancing sideways at the camera with a faint blush', label: 'Shy Glance' },
    { id: 'playful winking expression with a cheeky smirk', label: 'Wink' },
    { id: 'calm relaxed sleepy gaze with softly parted lips and relaxed brows', label: 'Sleepy Calm' },
    { id: 'bright excited beaming grin with wide sparkling eyes and raised brows', label: 'Excited' },
    { id: 'candid thoughtful look gazing off-camera toward the window', label: 'Looking Away' },
    { id: 'cute slight pout with furrowed brows looking straight into the lens', label: 'Pouting' },
    { id: 'curious surprised expression with wide eyes and raised eyebrows', label: 'Surprised' },
    { id: 'confident composed gentle smile with steady direct eye contact', label: 'Confident' },
];

const DEFAULT_SETTINGS = {
    schemaVersion: 2,
    comfyUrl: '',
    genMode: 'edit', // 'edit' (vae connected = exact local ImageEdit match, keeps face & glasses) | 'new_scene' (no vae)
    qualityMode: 'turbo', // 'turbo' (8 steps, CFG 1.0) | 'detail' (20 steps, CFG 3.5, bypass LoRA)
    formatPreset: 'post', // 'post' | 'square' | 'story'
    captionStyle: 'story', // 'story' (short casual IG) | 'prose' (longer reflective narrative)
    steps: 8,
    cfg: 1.0,
    resolution: 1024,
    sendToChat: true,
    selectedIds: [],
    autoOnReply: false,
    autoPostEnabled: false,
    autoPostEvery: 4, // every N AI replies
    autoPostBehavior: 'draft', // 'draft' | 'publish_story' | 'publish_post'
    autoStatusEnabled: true,
    autoReplyComments: true,
    useActivePreset: true, // Run LLM calls through TauriTavern's active Chat Completion preset via generateQuietPrompt first
    commentDirection: '', // Optional default direction for AI-generated follower comments
    unetName: 'qwen-image-2.1-step90000-Q4_K_M.gguf',
    clipName: 'Qwen3VL-8B-Instruct-Q4_K_M.gguf',
    vaeName: 'qwen_image_2.1_vae_bf16.safetensors',
    loraName: 'chatrlabs-omni-turbo-8step-fp32.safetensors',
};

const NEGATIVE_TURBO_PROMPT = 'teeth, showing teeth, visible teeth, open mouth showing teeth';
const NEGATIVE_DETAIL_PROMPT =
    'teeth, showing teeth, visible teeth, open mouth showing teeth, blurry, low quality, distorted face, deformed eyes, changed glasses shape, missing glasses, extra fingers, deformed hands, bad anatomy, watermark, text overlay, logo';

let state = {
    library: [], // [{ id, name, dataUrl, createdAt }]
    selectedIds: [],
    editedDataUrls: {}, // { [id]: dataUrl }
    activePollAbort: false,
    isGenerating: false,
    activeTab: 'feed', // 'feed' | 'profile' | 'studio' | 'settings'
    igCache: null,
    igCharId: null,
    replyCounter: 0,
    studioIdea: '',
    studioCaption: '',
    studioLocation: '',
    studioExpression: '',
    studioLastPrompt: '',
    studioPreview: null, // { dataUrl, prompt, caption, location, format, refs, createdAt }
    studioStatus: { msg: 'Pick 1–3 reference photo(s), describe your idea, and tap Generate.', cls: '' },
    lastError: '',
};

// --- Utilities ---
function escHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getCtx() {
    return window.SillyTavern?.getContext?.() || null;
}

function normalizeBaseUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '');
}

function getSettings() {
    const ctx = getCtx();
    if (!ctx) return { ...DEFAULT_SETTINGS };
    if (!ctx.extensionSettings[EXT_KEY]) {
        ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_SETTINGS };
    }
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (ctx.extensionSettings[EXT_KEY][k] === undefined) {
            ctx.extensionSettings[EXT_KEY][k] = v;
        }
    }
    // Migrate v2.0.0/v2.0.1 users off 'new_scene' (missing VAE) back to exact local 'edit' mode
    if ((ctx.extensionSettings[EXT_KEY].schemaVersion || 1) < 2) {
        ctx.extensionSettings[EXT_KEY].genMode = 'edit';
        ctx.extensionSettings[EXT_KEY].schemaVersion = 2;
        saveSettings();
    }
    if (!ctx.extensionSettings[EXT_KEY].comfyUrl) {
        const builtinUrl = ctx.extensionSettings?.sd?.comfy_url || '';
        if (builtinUrl) ctx.extensionSettings[EXT_KEY].comfyUrl = normalizeBaseUrl(builtinUrl);
    }
    return ctx.extensionSettings[EXT_KEY];
}

function saveSettings() {
    const ctx = getCtx();
    ctx?.saveSettingsDebounced?.();
}

function getCharInfo() {
    const ctx = getCtx();
    const charObj = (ctx?.characters && ctx?.characterId != null) ? ctx.characters[ctx.characterId] : null;
    const rawId = charObj?.avatar || ctx?.name2 || 'default';
    const name = ctx?.name2 || charObj?.name || 'Character';
    const safeHandle = name.toLowerCase().replace(/[^a-z0-9._]+/g, '').slice(0, 20) || 'character';
    let builtinAvatar = '';
    if (charObj?.avatar) {
        if (typeof window.__TAURITAVERN_THUMBNAIL__ === 'function') {
            try { builtinAvatar = window.__TAURITAVERN_THUMBNAIL__('avatar', charObj.avatar); } catch (_) {}
        }
        if (!builtinAvatar) builtinAvatar = `/characters/${encodeURIComponent(charObj.avatar)}`;
    }
    return { id: String(rawId), name, handle: safeHandle, builtinAvatar, charObj };
}

function timeAgo(ts) {
    const diff = Math.max(0, Math.floor((Date.now() - (ts || Date.now())) / 1000));
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
}

function uid(prefix = 'id') {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

// --- IndexedDB (v2 preserves existing `images` store and adds `ig_data`) ---
function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(DB_STORE_IMAGES)) {
                db.createObjectStore(DB_STORE_IMAGES, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(DB_STORE_IG)) {
                db.createObjectStore(DB_STORE_IG, { keyPath: 'charId' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function dbLoadAllImages() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE_IMAGES, 'readonly');
        const req = tx.objectStore(DB_STORE_IMAGES).getAll();
        req.onsuccess = () => {
            const items = (req.result || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            resolve(items);
        };
        req.onerror = () => reject(req.error);
    });
}

async function dbPutImage(item) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE_IMAGES, 'readwrite');
        tx.objectStore(DB_STORE_IMAGES).put(item);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

async function dbDeleteImage(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE_IMAGES, 'readwrite');
        tx.objectStore(DB_STORE_IMAGES).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

function defaultIgData(info) {
    return {
        charId: info.id,
        profile: {
            displayName: info.name,
            handle: info.handle,
            bio: 'Living in the moment.',
            followers: 8000,
            following: 196,
            statusNote: '',
            statusUpdatedAt: 0,
            avatarRefId: '', // optional override from library
        },
        posts: [], // [{ id, dataUrl, caption, location, prompt, likes, liked, createdAt, comments: [{id, author, text, isUser, createdAt}] }]
        stories: [], // [{ id, dataUrl, caption, prompt, createdAt }]
        drafts: [], // [{ id, dataUrl, caption, location, prompt, format, createdAt }]
    };
}

async function loadIgData() {
    const info = getCharInfo();
    if (state.igCache && state.igCharId === info.id) return state.igCache;
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE_IG, 'readonly');
        const req = tx.objectStore(DB_STORE_IG).get(info.id);
        req.onsuccess = () => {
            const base = defaultIgData(info);
            const found = req.result;
            const merged = found
                ? {
                    ...base,
                    ...found,
                    profile: { ...base.profile, ...(found.profile || {}) },
                    posts: Array.isArray(found.posts) ? found.posts : [],
                    stories: Array.isArray(found.stories) ? found.stories : [],
                    drafts: Array.isArray(found.drafts) ? found.drafts : [],
                }
                : base;
            // Upgrade legacy default follower counts (428 / 829,000) to 8,000
            if (merged.profile.followers === 428 || merged.profile.followers === 829000 || !Number.isFinite(Number(merged.profile.followers))) {
                merged.profile.followers = 8000;
            }
            state.igCharId = info.id;
            state.igCache = merged;
            resolve(merged);
        };
        req.onerror = () => reject(req.error);
    });
}

async function saveIgData(data) {
    const info = getCharInfo();
    data.charId = info.id;
    state.igCharId = info.id;
    state.igCache = data;
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE_IG, 'readwrite');
        tx.objectStore(DB_STORE_IG).put(data);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

function resolveProfileAvatar(ig) {
    const p = ig?.profile || {};
    if (p.avatarRefId) {
        const ref = state.library.find((x) => x.id === p.avatarRefId);
        if (ref) return state.editedDataUrls[ref.id] || ref.dataUrl;
    }
    const info = getCharInfo();
    if (info.builtinAvatar) return info.builtinAvatar;
    if (state.library.length) return state.library[0].dataUrl;
    return '';
}

function avatarHtml(src, name, cls = 'crp-ig-post-avatar') {
    if (src) return `<img class="${cls}" src="${src}" alt="${escHtml(name)}" />`;
    const initial = (name || '?').slice(0, 1).toUpperCase();
    return `<div class="${cls} crp-ig-avatar-fallback">${escHtml(initial)}</div>`;
}

// --- Image Conversion Helpers ---
function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(file);
    });
}

function dataUrlToBlob(dataUrl) {
    const [head, body] = dataUrl.split(',');
    const mimeMatch = head.match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(blob);
    });
}

function loadImageEl(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
    });
}

// --- ComfyUI API & Workflow Builder ---
async function uploadImageToComfy(baseUrl, blob, filename) {
    const form = new FormData();
    form.append('image', blob, filename);
    form.append('overwrite', 'true');
    const res = await fetch(`${baseUrl}/upload/image`, {
        method: 'POST',
        body: form,
    });
    if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Upload failed (${res.status}): ${txt.slice(0, 160)}`);
    }
    const data = await res.json();
    return data.name || filename;
}

function computeEditDims(imgW, imgH, res) {
    const targetArea = res * res;
    const ratio = Math.min(4, Math.max(0.25, (imgW || 1024) / (imgH || 1024)));
    return {
        width: Math.max(256, 32 * Math.round(Math.sqrt(targetArea * ratio) / 32)),
        height: Math.max(256, 32 * Math.round(Math.sqrt(targetArea / ratio) / 32)),
    };
}

/**
 * Builds the ComfyUI API graph for Qwen-Image 2.1.
 *
 * Key mode distinction (verified in ComfyUI `nodes_qwen.py` & `qwen_image21.py`):
 * - `new_scene`: omits `vae` from `TextEncodeQwenImage21` → `keep_vision=True`.
 *   Qwen3-VL sees her face & glasses semantically WITHOUT splicing pixel-locked
 *   `ref_latents`. Result: genuinely NEW pose, expression, outfit, angle & background!
 * - `edit`: connects `vae` to `TextEncodeQwenImage21` → attaches `ref_latents`.
 *   Result: pixel-aligned in-place edit preserving the reference composition.
 */
function buildWorkflow(uploadedNames, promptText, settings, dims, overrides = {}) {
    const seed = Math.floor(Math.random() * 2147483647);
    const res = Number(settings.resolution) || 1024;
    const qualityMode = overrides.qualityMode || settings.qualityMode || 'turbo';
    const isDetail = qualityMode === 'detail';

    const outW = dims?.width || res;
    const outH = dims?.height || res;
    const steps = isDetail ? Math.max(16, Number(settings.steps) > 12 ? Number(settings.steps) : 20) : (Number(settings.steps) || 8);
    const cfg = isDetail ? 3.5 : (Number(settings.cfg) || 1.0);
    const negPrompt = isDetail ? NEGATIVE_DETAIL_PROMPT : NEGATIVE_TURBO_PROMPT;

    // Always connect `vae` to `TextEncodeQwenImage21` (identical to local ImageEdit.json)
    // so `reference_latents` are ALWAYS spliced into the DiT to preserve her exact face & glasses.
    const teInputs = {
        clip: ['3', 0],
        vae: ['4', 0],
        prompt: promptText,
        negative_prompt: negPrompt,
        resolution: res,
    };

    const wf = {
        '3': {
            class_type: 'CLIPLoaderGGUF',
            inputs: {
                clip_name: settings.clipName,
                type: 'qwen_image',
            },
        },
        '4': {
            class_type: 'VAELoader',
            inputs: {
                vae_name: settings.vaeName,
            },
        },
        '5': {
            class_type: 'TextEncodeQwenImage21',
            inputs: teInputs,
        },
        '9': {
            class_type: 'EmptyLatentImage',
            inputs: {
                width: outW,
                height: outH,
                batch_size: 1,
            },
        },
        '10': {
            class_type: 'UnetLoaderGGUF',
            inputs: {
                unet_name: settings.unetName,
            },
        },
        '12': {
            class_type: 'QwenImage21Cache',
            inputs: {
                model: isDetail ? ['10', 0] : ['11', 0],
                device: 'auto',
                dtype: 'default',
            },
        },
        '13': {
            class_type: 'ModelSamplingFlux',
            inputs: {
                model: ['12', 0],
                max_shift: 0.6935483870967742,
                base_shift: 0.5,
                width: outW,
                height: outH,
            },
        },
        '14': {
            class_type: 'KSampler',
            inputs: {
                model: ['13', 0],
                positive: ['5', 0],
                negative: ['5', 1],
                latent_image: ['9', 0],
                seed,
                steps,
                cfg,
                sampler_name: 'euler',
                scheduler: 'simple',
                denoise: 1.0,
            },
        },
        '15': {
            class_type: 'VAEDecode',
            inputs: {
                samples: ['14', 0],
                vae: ['4', 0],
            },
        },
        '16': {
            class_type: 'SaveImage',
            inputs: {
                images: ['15', 0],
                filename_prefix: 'tauritavern_ig_edit',
            },
        },
    };

    if (!isDetail) {
        wf['11'] = {
            class_type: 'LoraLoaderModelOnly',
            inputs: {
                model: ['10', 0],
                lora_name: settings.loraName,
                strength_model: 1.0,
            },
        };
    }

    uploadedNames.forEach((fname, idx) => {
        const loadId = String(100 + idx * 2);
        const alphaId = String(101 + idx * 2);
        wf[loadId] = {
            class_type: 'LoadImage',
            inputs: { image: fname },
        };
        wf[alphaId] = {
            class_type: 'JoinImageWithAlpha',
            inputs: {
                image: [loadId, 0],
                alpha: [loadId, 1],
            },
        };
        wf['5'].inputs[`images.image_${idx + 1}`] = [alphaId, 0];
    });

    return wf;
}

async function queueAndWait(baseUrl, workflow, onStatus) {
    const res = await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow }),
    });
    if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Queue failed (${res.status}): ${txt.slice(0, 260)}`);
    }
    const { prompt_id } = await res.json();
    if (!prompt_id) throw new Error('ComfyUI did not return a prompt_id.');

    const start = Date.now();
    state.activePollAbort = false;
    while (!state.activePollAbort) {
        await new Promise((r) => setTimeout(r, 1500));
        const secs = Math.floor((Date.now() - start) / 1000);
        onStatus(`Generating on ComfyUI... (${secs}s)`);

        const hRes = await fetch(`${baseUrl}/history/${prompt_id}`);
        if (!hRes.ok) continue;
        const hist = await hRes.json();
        const entry = hist?.[prompt_id];
        if (!entry) continue;

        if (entry.status?.status_str === 'error') {
            const errMsg = JSON.stringify(entry.status.messages || 'Unknown ComfyUI error').slice(0, 320);
            throw new Error(`ComfyUI error: ${errMsg}`);
        }

        const outputs = entry.outputs || {};
        for (const nodeOut of Object.values(outputs)) {
            if (nodeOut?.images?.length) {
                const imgMeta = nodeOut.images[0];
                const params = new URLSearchParams({
                    filename: imgMeta.filename,
                    subfolder: imgMeta.subfolder || '',
                    type: imgMeta.type || 'output',
                });
                const imgRes = await fetch(`${baseUrl}/view?${params.toString()}`);
                if (!imgRes.ok) throw new Error(`Failed to fetch output image (${imgRes.status})`);
                return await imgRes.blob();
            }
        }
    }
    throw new Error('Cancelled.');
}

async function testComfyConnection(baseUrl) {
    const clean = normalizeBaseUrl(baseUrl);
    if (!clean) throw new Error('Enter a ComfyUI URL first.');
    const res = await fetch(`${clean}/system_stats`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const dev = data?.devices?.[0];
    const vramGB = dev?.vram_total ? (dev.vram_total / (1024 ** 3)).toFixed(1) : '?';
    return `${dev?.name || 'GPU'} (${vramGB} GB VRAM) · ComfyUI ${data?.system?.comfyui_version || ''}`;
}

// --- Safe LLM Helper (uses generateRaw first so Chutes never rejects empty messages[]) ---
function stripAgeMentions(text) {
    return String(text || '')
        .replace(/\b\d{1,2}[\s-]*(year[s]?[\s-]*old|yr[s]?[\s-]*old|y\.?o\.?)\b/gi, '')
        .replace(/\b(in\s+(her|his|their)\s+(early|mid|late)?\s*(teens|twenties|thirties|forties|fifties|\d0s))\b/gi, '')
        .replace(/\b(aged?\s+\d{1,2}|teenage[r]?|adolescent|youthful|young|elderly|middle-aged|minor|girl|boy)\b/gi, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+,/g, ',')
        .trim();
}

function cleanJsonBlock(raw) {
    let s = String(raw || '').trim();
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) s = fenced[1].trim();
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) s = s.slice(start, end + 1);
    return JSON.parse(s);
}

function getActivePresetContext(maxChars = 3500) {
    const ctx = getCtx();
    if (!ctx) return '';
    const cs = ctx.chatCompletionSettings || ctx.oai_settings || null;
    if (!cs) return '';

    const parts = [];
    const prompts = Array.isArray(cs.prompts) ? cs.prompts : [];
    const promptById = new Map();
    for (const p of prompts) {
        if (p && p.identifier) promptById.set(p.identifier, p);
    }

    // Respect the user's active prompt_order when available
    const orderList = Array.isArray(cs.prompt_order) ? cs.prompt_order : [];
    const activeOrder =
        orderList.find((o) => o && (o.character_id === 100001 || o.character_id === 100000))?.order ||
        orderList[0]?.order ||
        [];

    const skipIds = new Set([
        'chatHistory',
        'worldInfoBefore',
        'worldInfoAfter',
        'charDescription',
        'charPersonality',
        'scenario',
        'dialogueExamples',
        'personaDescription',
        'enhanceDefinitions',
    ]);

    const pushPrompt = (p, enabledOverride) => {
        if (!p || p.marker) return;
        if (enabledOverride === false || (enabledOverride === undefined && p.enabled === false)) return;
        if (skipIds.has(p.identifier)) return;
        const txt = String(p.content || '').trim();
        if (!txt) return;
        parts.push(txt);
    };

    if (activeOrder.length) {
        for (const item of activeOrder) {
            if (!item || !item.identifier) continue;
            pushPrompt(promptById.get(item.identifier), item.enabled);
        }
    } else {
        for (const p of prompts) {
            pushPrompt(p, p.enabled);
        }
    }

    // Also include main/nsfw/jailbreak top-level fields if not already pulled via prompts[]
    for (const k of ['main_prompt', 'nsfw_prompt', 'jailbreak_prompt']) {
        const val = String(cs[k] || '').trim();
        if (val && !parts.some((x) => x === val)) parts.push(val);
    }

    return parts.join('\n\n').slice(0, maxChars).trim();
}

async function callLLM(systemPrompt, userPrompt, responseLength = 420) {
    const ctx = getCtx();
    if (!ctx) throw new Error('TauriTavern context unavailable.');

    const settings = getSettings();
    const usePreset = settings.useActivePreset !== false;

    // ALWAYS put the active Chat Completion preset FIRST as the PRIMARY authority over everything else
    const presetText = usePreset ? getActivePresetContext(4000) : '';
    const fullSystem = presetText
        ? `[PRIMARY AUTHORITY — ACTIVE CHAT COMPLETION PRESET]\nFollow every rule, tone, style, and instruction in this preset FIRST before anything else. If any extension task rule below conflicts with this preset, revise your output to follow the preset.\n\n${presetText}\n\n[SECONDARY EXTENSION TASK]\n${systemPrompt}`
        : systemPrompt;
    const combined = `${fullSystem}\n\n${userPrompt}`;

    const quietAttempts = [];
    if (typeof ctx.generateQuietPrompt === 'function') {
        // Runs through TauriTavern's full active Chat Completion preset, prompt order, character card & World Info
        quietAttempts.push(() => ctx.generateQuietPrompt({
            quietPrompt: combined,
            skipWIAN: false,
            quietToLoud: false,
            responseLength,
        }));
        quietAttempts.push(() => ctx.generateQuietPrompt(combined, false, false));
        quietAttempts.push(() => ctx.generateQuietPrompt(combined));
    }

    const rawAttempts = [];
    if (typeof ctx.generateRaw === 'function') {
        rawAttempts.push(() => ctx.generateRaw({
            prompt: userPrompt,
            systemPrompt: fullSystem,
            responseLength,
            trimNames: false,
        }));
        rawAttempts.push(() => ctx.generateRaw(userPrompt, undefined, false, false, fullSystem, responseLength));
    }

    const attempts = usePreset
        ? [...quietAttempts, ...rawAttempts]
        : [...rawAttempts, ...quietAttempts];

    let lastErr = null;
    for (const run of attempts) {
        try {
            const out = await run();
            const text = String(out || '').trim();
            if (text.length > 0) return text;
        } catch (err) {
            lastErr = err;
        }
    }
    throw new Error(lastErr?.message || 'LLM returned an empty response. Check API connection.');
}

function getLastChatSnippet(maxMsgs = 3) {
    const ctx = getCtx();
    if (!ctx?.chat?.length) return '';
    const collected = [];
    for (let i = ctx.chat.length - 1; i >= 0 && collected.length < maxMsgs; i--) {
        const m = ctx.chat[i];
        if (!m || m.is_system || typeof m.mes !== 'string') continue;
        const clean = m.mes.replace(/\[Shared IG Post[^\]]*\]/gi, '').replace(/\*+/g, '').trim();
        if (!clean) continue;
        collected.unshift(`${m.is_user ? 'User' : (m.name || 'Character')}: ${clean.slice(0, 350)}`);
    }
    return collected.join('\n');
}

function getLastCharMessage() {
    const ctx = getCtx();
    if (!ctx?.chat?.length) return '';
    // Prefer the latest non-empty AI message; if none (e.g. only user sent one), fall back to latest non-empty text message
    for (let i = ctx.chat.length - 1; i >= 0; i--) {
        const m = ctx.chat[i];
        if (m && !m.is_user && !m.is_system && typeof m.mes === 'string') {
            const clean = m.mes.replace(/\[Shared IG Post[^\]]*\]/gi, '').replace(/\*+/g, '').trim();
            if (clean) return clean.slice(0, 600);
        }
    }
    for (let i = ctx.chat.length - 1; i >= 0; i--) {
        const m = ctx.chat[i];
        if (m && !m.is_system && typeof m.mes === 'string') {
            const clean = m.mes.replace(/\*+/g, '').trim();
            if (clean) return clean.slice(0, 600);
        }
    }
    return '';
}

async function generateImagePrompt({ ideaText = '', expression = '', genMode = 'edit', refCount = 1 }) {
    const refsTag = refCount > 1 ? 'the reference images' : 'the reference image';
    const expHint = expression ? `Expression: ${expression}.` : 'Show a clear, natural facial expression matching the emotion of the moment.';

    // Use the last 3 real text messages so the prompt has full context of what is happening right now
    const recentChat = getLastChatSnippet(3);
    const sceneSource = ideaText.trim() || recentChat || 'standing casually in a sunlit room, smiling softly at the camera';

    const lockLine = `Keep her exact face, glasses, hair, and identity identical to ${refsTag}. Closed-mouth natural expression, no visible teeth.`;
    const ensureLock = (txt) => {
        const s = stripAgeMentions(String(txt || '').replace(/^["'`]+|["'`]+$/g, '').trim());
        if (!s) return '';
        return /keep her exact face/i.test(s) ? s : `${s} ${lockLine}`;
    };

    const sys = `You convert the latest chat moment into a single concrete, vivid image-edit prompt strictly in ENGLISH for Qwen-Image-2.1.
Never mention age, numbers of years, "young", "teen", ethnicity, skin tone, face shape, eye color, nose, lips, hair color/style, or describe/change her glasses. Output ONLY the final English prompt.`;

    const user = `Look at the last 3 chat messages below and write ONE natural, vivid English photographic prompt showing what is happening visually right now:

${sceneSource}

Follow this exact structure:
"Change the background, lighting, pose, and outfit completely: place the woman from ${refsTag} [specific physical action, pose, body angle, hand placement, and gaze direction happening in this moment], [expression]. She is wearing [natural outfit that fits this exact situation]. [Specific setting/location details, props/objects involved, waist-up or medium camera framing, lighting direction and shadows]. Natural skin texture, shot on a 35mm lens with shallow depth of field and subtle film grain. ${lockLine}"

Rules:
- ${expHint}
- Show what is ACTUALLY happening in the moment above (do NOT be vague, do NOT keep the original background or outfit from the reference photo).
- Translate any non-English text into natural English. No dialogue, quotes, markdown, or buzzwords like "8k" / "masterpiece".
- Output ONLY the prompt.`;

    try {
        const raw = await callLLM(sys, user, 320);
        const cleaned = ensureLock(raw);
        if (cleaned.length > 20) return cleaned;
    } catch (err) {
        state.lastError = err.message;
        console.warn('[CharGram] generateImagePrompt fallback:', err);
    }

    const fallbackExp = expression ? `with a ${expression}` : 'with a natural expression matching the moment';
    return ensureLock(
        `Change the background, lighting, pose, and outfit completely: place the woman from ${refsTag} in this scene: ${sceneSource}, ${fallbackExp}. She is dressed naturally for the situation, with realistic lighting and a detailed new background, framed from the waist up. Natural skin texture, shot on a 35mm lens with shallow depth of field.`
    );
}

function getCharacterLoreContext(maxChars = 1400) {
    const info = getCharInfo();
    const ctx = getCtx();
    const parts = [];
    const c = info.charObj;
    const data = c?.data || c || {};

    if (data.description) parts.push(`Character Description: ${String(data.description).trim().slice(0, 450)}`);
    if (data.personality) parts.push(`Personality: ${String(data.personality).trim().slice(0, 260)}`);
    if (data.scenario) parts.push(`Scenario: ${String(data.scenario).trim().slice(0, 260)}`);

    // Collect enabled entries from Character Book (embedded lorebook)
    const bookEntries = data?.character_book?.entries;
    if (bookEntries) {
        const list = Array.isArray(bookEntries) ? bookEntries : Object.values(bookEntries);
        const texts = list
            .filter((e) => e && e.enabled !== false && e.disable !== true && (e.content || e.entry))
            .slice(0, 8)
            .map((e) => String(e.content || e.entry).trim().slice(0, 220));
        if (texts.length) parts.push(`Lorebook:\n- ${texts.join('\n- ')}`);
    }

    // Collect enabled entries from global/active World Info if exposed on context
    const wi = ctx?.worldInfo || ctx?.world_info;
    if (wi && typeof wi === 'object') {
        const entries = wi.entries ? (Array.isArray(wi.entries) ? wi.entries : Object.values(wi.entries)) : [];
        const wiTexts = entries
            .filter((e) => e && !e.disable && e.content)
            .slice(0, 6)
            .map((e) => String(e.content).trim().slice(0, 200));
        if (wiTexts.length) parts.push(`World Info:\n- ${wiTexts.join('\n- ')}`);
    }

    return parts.join('\n').slice(0, maxChars);
}

async function generatePostBundleWithGemma(customDirection = '') {
    const info = getCharInfo();
    const settings = getSettings();
    const captionStyle = settings.captionStyle === 'prose' ? 'prose' : 'story';
    const loreCtx = getCharacterLoreContext(1400);
    const snippet = getLastChatSnippet(3);

    const captionRule = captionStyle === 'prose'
        ? `Write a lyrical, reflective **prose** caption (3–5 evocative natural sentences in ${info.name}'s inner voice, weaving in her persona, lore/background, feelings, and the current scenario; no hashtags unless subtle).`
        : `Write a short, casual **story-style** Instagram caption (1–2 punchy sentences in ${info.name}'s authentic voice, reflecting her persona and current mood, plus optional 1–3 relevant hashtags).`;

    const voiceRule = `Write the "caption" in ${info.name}'s exact natural language, slang, dialect, and speech style defined by her lorebooks and character persona (for example, Manglish, Malay-English mix, Singlish, or whatever dialect/ethnicity her card uses — match it naturally without forcing stereotypes). Keep "idea" and "expression" strictly in ENGLISH for image generation.`;

    const sys = `You manage ${info.name}'s Instagram account. Ground everything in her persona, lorebooks, and current scenario. Return ONLY valid JSON (no markdown, no explanation) with keys:
- "idea": concrete visual scene idea in ENGLISH for a realistic photo (pose, expression, outfit, location, lighting; NO age or facial feature descriptions).
- "caption": ${captionRule} ${voiceRule}
- "location": short realistic location label (2-4 words).
- "format": either "post" or "story".
- "expression": short exact facial expression description in English.`;

    const ctxBlock = [
        loreCtx ? `Persona & Lorebooks:\n${loreCtx}` : '',
        `Recent Chat Scenario (last 3 messages):\n${snippet || '(relaxed everyday moment)'}`,
        customDirection ? `User direction for what ${info.name} is posting: "${customDirection}"` : '',
    ].filter(Boolean).join('\n\n');

    const user = `${ctxBlock}\n\nGenerate one authentic Instagram ${captionStyle === 'prose' ? 'post (prose caption)' : 'post/story'} that fits who ${info.name} truly is according to her lorebooks and persona.`;

    const raw = await callLLM(sys, user, captionStyle === 'prose' ? 560 : 420);
    const obj = cleanJsonBlock(raw);
    return {
        idea: stripAgeMentions(obj.idea || customDirection || 'smiling casually with coffee by a sunlit window'),
        caption: String(obj.caption || '').trim(),
        location: String(obj.location || '').trim(),
        format: obj.format === 'story' ? 'story' : 'post',
        expression: String(obj.expression || '').trim(),
    };
}

async function generateStatusNoteWithGemma() {
    const info = getCharInfo();
    const loreCtx = getCharacterLoreContext(500);
    const snippet = getLastChatSnippet(3);
    const sys = `You write a very short Instagram Note status bubble (max 55 characters, natural casual tone, 0-1 emoji) in ${info.name}'s exact natural language, dialect, and speech style from her persona and lorebooks (e.g., Manglish/slang if her card uses it). Output ONLY the note text, no quotes.`;
    const user = `${loreCtx ? `Persona/Lore:\n${loreCtx}\n\n` : ''}Current vibe:\n${snippet || '(chill everyday mood)'}`;
    const raw = await callLLM(sys, user, 80);
    return String(raw || '').replace(/^["'`]+|["'`]+$/g, '').trim().slice(0, 60);
}

async function generateBioWithGemma() {
    const info = getCharInfo();
    const loreCtx = getCharacterLoreContext(700);
    const sys = `Write a short, authentic Instagram bio (1-2 short lines, max 120 chars) for ${info.name} in her natural language, dialect, and voice from her persona and lorebooks (e.g., Manglish/slang if her card uses it). Output ONLY the bio.`;
    const raw = await callLLM(sys, `Character: ${info.name}\n${loreCtx ? `${loreCtx}\n` : ''}Recent context:\n${getLastChatSnippet(2) || '(everyday lifestyle)'}`, 120);
    return String(raw || '').replace(/^["'`]+|["'`]+$/g, '').trim().slice(0, 150);
}

async function generateAiCommentsForPost(post, userComment = '', commentDirection = '') {
    const info = getCharInfo();
    const ctx = getCtx();
    const settings = getSettings();
    const userName = ctx?.name1 || 'You';
    const userPersona = ctx?.powerUserSettings?.persona_description || ctx?.persona_description || '';
    const loreCtx = getCharacterLoreContext(900);
    const chatHist = getLastChatSnippet(6);
    const existingComments = (post.comments || [])
        .slice(-6)
        .map((c) => `${c.author}: ${c.text}`)
        .join('\n');
    const dir = String(commentDirection || settings.commentDirection || '').trim();

    const sys = `Generate realistic Instagram comments strictly as a JSON object: {"comments": [{"author": "handle", "text": "comment"}]}. Match the exact natural language, dialect, slang, and cultural vibe of the character's persona and lorebooks (e.g., Manglish/local slang if her card uses it). Followers/mutuals naturally call her "Kaklin" or "Alin". Keep comments short, casual, and authentic.`;

    const user = userComment
        ? [
            loreCtx ? `Character Persona & Lorebooks:\n${loreCtx}` : '',
            userPersona ? `Who the commenter (${userName}) is:\n${String(userPersona).trim().slice(0, 400)}` : `Commenter name: ${userName}`,
            chatHist ? `Recent Chat History between ${userName} and ${info.name}:\n${chatHist}` : '',
            `Post caption: "${post.caption}" (location: "${post.location || ''}")`,
            existingComments ? `Other comments on this post:\n${existingComments}` : '',
            `${userName} just commented: "${userComment}"`,
            `Write 1 short, natural in-character reply from "${info.handle}" that remembers who ${userName} is and the chat history above.`,
        ].filter(Boolean).join('\n\n')
        : [
            loreCtx ? `Character Persona & Lorebooks:\n${loreCtx}` : '',
            chatHist ? `Recent Chat Vibe:\n${chatHist}` : '',
            `Post by ${info.name} (@${info.handle}) at "${post.location || 'nearby'}" with caption: "${post.caption}".`,
            dir ? `REQUIRED COMMENT TYPE / DIRECTION FROM USER: "${dir}"` : '',
            existingComments ? `Already commented:\n${existingComments}` : '',
            `Write 3 to 4 realistic, varied comments mixing BOTH: (1) people mentioned in her lorebooks/world (if any) and (2) everyday random followers/mutuals with realistic lowercase handles. Have followers naturally refer to her as "Kaklin" or "Alin".${dir ? ' Follow the user comment direction above closely!' : ''} Make the comment section feel genuinely alive!`,
        ].filter(Boolean).join('\n\n');

    const raw = await callLLM(sys, user, 320);
    const obj = cleanJsonBlock(raw);
    return Array.isArray(obj.comments) ? obj.comments.filter((c) => c && c.text) : [];
}

// --- Core ComfyUI Generation Pipeline ---
async function executeComfyGeneration({ refIds, promptText, formatPreset, genMode, qualityMode, onStatus = () => {} }) {
    const settings = getSettings();
    const baseUrl = normalizeBaseUrl(settings.comfyUrl);
    if (!baseUrl) throw new Error('Set your ComfyUI URL in Settings first.');

    if (!state.library.length) state.library = await dbLoadAllImages();
    const chosen = (refIds || []).filter((id) => state.library.some((x) => x.id === id)).slice(0, MAX_REFS);
    if (!chosen.length) throw new Error('Add & select at least 1 reference photo first.');

    const uploadedNames = [];
    let firstImgDims = null;
    for (let i = 0; i < chosen.length; i++) {
        const id = chosen[i];
        const item = state.library.find((x) => x.id === id);
        onStatus(`Uploading ref ${i + 1}/${chosen.length} (${item.name || 'image'})...`);
        const dataUrl = state.editedDataUrls[id] || item.dataUrl;
        if (!firstImgDims) {
            try {
                const imgEl = await loadImageEl(dataUrl);
                firstImgDims = { w: imgEl.width, h: imgEl.height };
            } catch (_) {}
        }
        const blob = dataUrlToBlob(dataUrl);
        const nonce = Math.random().toString(36).slice(2, 7);
        const remoteName = `ig_ref_${i + 1}_${Date.now()}_${nonce}.png`;
        const savedName = await uploadImageToComfy(baseUrl, blob, remoteName);
        uploadedNames.push(savedName);
    }

    const activeMode = genMode || settings.genMode || 'new_scene';
    const activeQuality = qualityMode || settings.qualityMode || 'turbo';
    const preset = FORMAT_PRESETS[formatPreset || settings.formatPreset || 'post'] || FORMAT_PRESETS.post;
    const dims = activeMode === 'edit' && firstImgDims
        ? computeEditDims(firstImgDims.w, firstImgDims.h, Number(settings.resolution) || 1024)
        : { width: preset.width, height: preset.height };

    onStatus(`Running ${activeMode === 'edit' ? 'In-Place Edit' : 'New Scene'} (${activeQuality === 'detail' ? 'High Detail' : 'Turbo'}) at ${dims.width}×${dims.height}...`);
    const workflow = buildWorkflow(uploadedNames, promptText, settings, dims, {
        genMode: activeMode,
        qualityMode: activeQuality,
    });
    const outBlob = await queueAndWait(baseUrl, workflow, onStatus);
    const outDataUrl = await blobToDataUrl(outBlob);
    return { outDataUrl, uploadedNames, dims, promptText };
}

async function insertImageIntoChat(dataUrl, caption = '') {
    const ctx = getCtx();
    if (!ctx || !Array.isArray(ctx.chat)) return false;
    const msg = {
        name: ctx.name2 || 'Assistant',
        is_user: false,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: caption || '',
        extra: { image: dataUrl, title: 'CharGram Image' },
    };
    ctx.chat.push(msg);
    if (typeof ctx.addOneMessage === 'function') ctx.addOneMessage(msg);
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    return true;
}

// --- Autonomous Chat Integration ---
async function handleChatReplyHook() {
    const settings = getSettings();
    const info = getCharInfo();

    state.replyCounter += 1;

    // 0) Organically grow follower count while chatting (even if auto-post is off)
    try {
        const igGrow = await loadIgData();
        const delta = 2 + Math.floor(Math.random() * 14); // +2 to +15 followers per chat turn
        igGrow.profile.followers = (Number(igGrow.profile.followers) || 8000) + delta;
        await saveIgData(igGrow);
        if (document.getElementById('crp-ig-backdrop') && state.activeTab === 'profile') {
            renderIgApp();
        }
    } catch (_) {}

    if (!settings.autoOnReply && !settings.autoPostEnabled && !settings.autoStatusEnabled) return;

    // 1) Auto-refresh status note occasionally
    if (settings.autoStatusEnabled && state.replyCounter % 3 === 1) {
        try {
            const note = await generateStatusNoteWithGemma();
            if (note) {
                const ig = await loadIgData();
                ig.profile.statusNote = note;
                ig.profile.statusUpdatedAt = Date.now();
                await saveIgData(ig);
            }
        } catch (_) {}
    }

    // 2) Auto-post / draft a Story or Post while chatting
    const every = Math.max(2, Number(settings.autoPostEvery) || 4);
    if (settings.autoPostEnabled && state.replyCounter % every === 0 && !state.isGenerating) {
        if (!normalizeBaseUrl(settings.comfyUrl)) return;
        if (!state.library.length) state.library = await dbLoadAllImages();
        const refIds = (settings.selectedIds || []).filter((id) => state.library.some((x) => x.id === id));
        if (!refIds.length && state.library.length) refIds.push(state.library[0].id);
        if (!refIds.length) return;

        state.isGenerating = true;
        try {
            window.toastr?.info?.(`${info.name} is creating a new Instagram update...`, 'CharGram');
            const bundle = await generatePostBundleWithGemma('');
            const prompt = await generateImagePrompt({
                ideaText: bundle.idea,
                expression: bundle.expression,
                genMode: settings.genMode,
                refCount: refIds.length,
            });
            const { outDataUrl } = await executeComfyGeneration({
                refIds,
                promptText: prompt,
                formatPreset: bundle.format,
                genMode: settings.genMode,
                qualityMode: settings.qualityMode,
            });
            const ig = await loadIgData();
            if (settings.autoPostBehavior === 'publish_story') {
                ig.stories.unshift({ id: uid('story'), dataUrl: outDataUrl, caption: bundle.caption, prompt, createdAt: Date.now() });
                ig.profile.followers = (Number(ig.profile.followers) || 8000) + (8 + Math.floor(Math.random() * 28));
                window.toastr?.success?.(`${info.name} added a new Story!`, 'CharGram');
            } else if (settings.autoPostBehavior === 'publish_post') {
                ig.posts.unshift({
                    id: uid('post'),
                    dataUrl: outDataUrl,
                    caption: bundle.caption,
                    location: bundle.location,
                    prompt,
                    likes: Math.floor(120 + Math.random() * 480),
                    liked: false,
                    createdAt: Date.now(),
                    comments: [],
                });
                ig.profile.followers = (Number(ig.profile.followers) || 8000) + (20 + Math.floor(Math.random() * 56));
                window.toastr?.success?.(`${info.name} published a new Post!`, 'CharGram');
            } else {
                ig.drafts.unshift({
                    id: uid('draft'),
                    dataUrl: outDataUrl,
                    caption: bundle.caption,
                    location: bundle.location,
                    prompt,
                    format: bundle.format,
                    createdAt: Date.now(),
                });
                window.toastr?.success?.(`New IG Draft ready for review!`, 'CharGram');
            }
            await saveIgData(ig);
            if (document.getElementById('crp-ig-backdrop')) renderIgApp();
        } catch (err) {
            console.warn('[CharGram] Auto-post error:', err);
        } finally {
            state.isGenerating = false;
        }
        return;
    }

    // 3) Legacy auto-image directly in chat if toggled on
    if (settings.autoOnReply && !state.isGenerating && normalizeBaseUrl(settings.comfyUrl)) {
        if (!state.library.length) state.library = await dbLoadAllImages();
        const refIds = (settings.selectedIds || []).filter((id) => state.library.some((x) => x.id === id));
        if (!refIds.length) return;
        state.isGenerating = true;
        try {
            const prompt = await generateImagePrompt({ ideaText: '', genMode: settings.genMode, refCount: refIds.length });
            const { outDataUrl } = await executeComfyGeneration({ refIds, promptText: prompt, formatPreset: 'post' });
            await insertImageIntoChat(outDataUrl);
        } catch (err) {
            window.toastr?.error?.(String(err?.message || err), 'CharGram');
        } finally {
            state.isGenerating = false;
        }
    }
}

async function quickGenerateFromChat(statusCb = () => {}) {
    const settings = getSettings();
    const baseUrl = normalizeBaseUrl(settings.comfyUrl);
    if (!baseUrl) {
        const msg = 'Set your ComfyUI URL in CharGram → Settings first.';
        statusCb(msg, 'err');
        window.toastr?.error?.(msg, 'CharGram');
        return;
    }
    if (!state.library.length) state.library = await dbLoadAllImages();
    const refIds = (state.selectedIds.length ? state.selectedIds : (settings.selectedIds || []))
        .filter((id) => state.library.some((x) => x.id === id))
        .slice(0, MAX_REFS);
    if (!refIds.length && state.library.length) refIds.push(state.library[0].id);
    if (!refIds.length) {
        const msg = 'Add at least 1 reference photo in CharGram → Studio first.';
        statusCb(msg, 'err');
        window.toastr?.error?.(msg, 'CharGram');
        return;
    }
    if (state.isGenerating) return;

    state.isGenerating = true;
    try {
        statusCb('Reading latest chat scenario & writing English prompt...', '');
        window.toastr?.info?.('Creating prompt from chat & generating image...', 'CharGram');
        const prompt = await generateImagePrompt({
            ideaText: '',
            expression: state.studioExpression || '',
            genMode: settings.genMode,
            refCount: refIds.length,
        });
        state.studioLastPrompt = prompt;
        statusCb(`Prompt: ${prompt.slice(0, 120)}...`, '');
        const { outDataUrl } = await executeComfyGeneration({
            refIds,
            promptText: prompt,
            formatPreset: settings.formatPreset || 'post',
            genMode: settings.genMode,
            qualityMode: settings.qualityMode,
            onStatus: (s) => statusCb(s, ''),
        });
        await insertImageIntoChat(outDataUrl);
        statusCb(`Done! Prompt used: ${prompt}`, 'ok');
        window.toastr?.success?.('Image added to chat!', 'CharGram');
        return outDataUrl;
    } catch (err) {
        const em = String(err?.message || err);
        statusCb(em, 'err');
        window.toastr?.error?.(em, 'CharGram');
    } finally {
        state.isGenerating = false;
    }
}

async function openChatImageModal() {
    document.getElementById('crp-modal-backdrop')?.remove();
    const settings = getSettings();
    state.library = await dbLoadAllImages();
    if (!state.selectedIds.length && Array.isArray(settings.selectedIds) && settings.selectedIds.length) {
        state.selectedIds = settings.selectedIds.filter((id) => state.library.some((x) => x.id === id)).slice(0, MAX_REFS);
    }

    const bd = document.createElement('div');
    bd.id = 'crp-modal-backdrop';
    bd.innerHTML = `
        <div id="crp-modal">
            <div class="crp-header">
                <h3>Generate Image (from Chat)</h3>
                <button class="crp-close" id="crp-cm-close">&times;</button>
            </div>
            <div class="crp-body">
                <div class="crp-gallery" id="crp-cm-gallery" style="max-height:260px;"></div>
                <button type="button" class="crp-btn crp-btn-primary" id="crp-cm-gen" style="width:100%; min-height:42px; font-size:14px;">
                    Generate
                </button>
                <div class="crp-status" id="crp-cm-status" style="display:none;"></div>
                <details id="crp-cm-prompt-wrap" style="${state.studioLastPrompt ? '' : 'display:none;'}">
                    <summary style="cursor:pointer;font-size:11px;color:#8e8e8e;">Show / Edit prompt used</summary>
                    <textarea class="crp-textarea" id="crp-cm-prompt-text" style="font-size:11px;min-height:84px;margin-top:6px;">${escHtml(state.studioLastPrompt || '')}</textarea>
                    <div class="crp-row" style="margin-top:6px;">
                        <button type="button" class="crp-btn crp-btn-sm" id="crp-cm-regen-prompt" style="flex:1;">↻ Regenerate Prompt</button>
                        <button type="button" class="crp-btn crp-btn-sm crp-btn-primary" id="crp-cm-use-edited" style="flex:1;">Run This Prompt</button>
                    </div>
                </details>
                <div class="crp-row-between" style="opacity:0.75;">
                    <input type="file" id="crp-cm-file" accept="image/*" multiple style="display:none;" />
                    <button type="button" class="crp-btn crp-btn-sm" id="crp-cm-add">+ Add Photo</button>
                    <span id="crp-cm-count" style="font-size:11px;color:#a8a8a8;"></span>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(bd);

    const gal = bd.querySelector('#crp-cm-gallery');
    const genBtn = bd.querySelector('#crp-cm-gen');
    const statusEl = bd.querySelector('#crp-cm-status');
    const promptWrap = bd.querySelector('#crp-cm-prompt-wrap');
    const promptTextEl = bd.querySelector('#crp-cm-prompt-text');
    const countEl = bd.querySelector('#crp-cm-count');
    const fileInp = bd.querySelector('#crp-cm-file');

    const setStatus = (msg, cls = '') => {
        statusEl.style.display = 'block';
        statusEl.textContent = msg;
        statusEl.className = `crp-status ${cls}`.trim();
    };

    const draw = () => {
        gal.innerHTML = '';
        countEl.textContent = `${state.selectedIds.length} / ${MAX_REFS} selected`;
        if (!state.library.length) {
            gal.innerHTML = `<div class="crp-empty">Tap <b>+ Add Photo</b> below to add reference images.</div>`;
            return;
        }
        state.library.forEach((item) => {
            const idx = state.selectedIds.indexOf(item.id);
            const card = document.createElement('div');
            card.className = `crp-thumb ${idx >= 0 ? 'selected' : ''}`;
            card.innerHTML = `
                <img src="${state.editedDataUrls[item.id] || item.dataUrl}" alt="${escHtml(item.name || 'ref')}" />
                ${idx >= 0 ? `<span class="crp-thumb-badge">${idx + 1}</span>` : ''}
            `;
            card.addEventListener('click', () => {
                const i = state.selectedIds.indexOf(item.id);
                if (i >= 0) state.selectedIds.splice(i, 1);
                else if (state.selectedIds.length < MAX_REFS) state.selectedIds.push(item.id);
                else setStatus(`Max ${MAX_REFS} reference photos selected.`, 'err');
                settings.selectedIds = [...state.selectedIds];
                saveSettings();
                draw();
            });
            gal.appendChild(card);
        });
    };
    draw();

    bd.querySelector('#crp-cm-close').addEventListener('click', () => { bd.remove(); });
    bd.addEventListener('click', (e) => { if (e.target === bd) { bd.remove(); } });
    bd.querySelector('#crp-cm-add').addEventListener('click', () => fileInp.click());
    fileInp.addEventListener('change', async () => {
        for (const f of Array.from(fileInp.files || [])) {
            const rec = { id: uid('ref'), name: f.name, dataUrl: await fileToDataUrl(f), createdAt: Date.now() };
            await dbPutImage(rec);
            state.library.unshift(rec);
            if (state.selectedIds.length < MAX_REFS) state.selectedIds.push(rec.id);
        }
        settings.selectedIds = [...state.selectedIds];
        saveSettings();
        fileInp.value = '';
        draw();
    });

    const runModalGeneration = async (customPromptText = '') => {
        if (!state.selectedIds.length) {
            setStatus('Select at least 1 reference photo first.', 'err');
            return;
        }
        if (!normalizeBaseUrl(settings.comfyUrl)) {
            setStatus('Set your ComfyUI URL in CharGram → Settings first.', 'err');
            return;
        }
        if (state.isGenerating) return;
        state.isGenerating = true;
        genBtn.disabled = true;
        genBtn.textContent = 'Generating...';
        try {
            let prompt = String(customPromptText || '').trim();
            if (!prompt) {
                setStatus('Reading preset, persona, lorebooks & last 3 chat messages... (you can close this & keep chatting!)');
                window.toastr?.info?.('Generating image in the background — keep chatting!', 'CharGram');
                let ideaText = '';
                let exprText = '';
                try {
                    const bundle = await generatePostBundleWithGemma('');
                    ideaText = bundle.idea || '';
                    exprText = bundle.expression || '';
                } catch (e) {
                    console.warn('[CharGram] bundle step fallback:', e);
                }
                prompt = await generateImagePrompt({
                    ideaText,
                    expression: exprText,
                    genMode: 'edit',
                    refCount: state.selectedIds.length,
                });
            } else {
                setStatus('Running ComfyUI with your edited prompt... (you can close this & keep chatting!)');
                window.toastr?.info?.('Generating image in the background — keep chatting!', 'CharGram');
            }
            state.studioLastPrompt = prompt;
            if (document.body.contains(promptWrap)) {
                promptWrap.style.display = 'block';
                promptTextEl.value = prompt;
            }
            const lp = document.getElementById('crp-drawer-last-prompt');
            if (lp) lp.textContent = prompt;

            const { outDataUrl } = await executeComfyGeneration({
                refIds: state.selectedIds,
                promptText: prompt,
                formatPreset: settings.formatPreset || 'post',
                genMode: 'edit',
                qualityMode: settings.qualityMode,
                onStatus: (s) => { if (document.body.contains(statusEl)) setStatus(s); },
            });
            await insertImageIntoChat(outDataUrl);
            if (document.body.contains(statusEl)) {
                setStatus('Done! Image added to chat. Open "Show / Edit prompt used" to tweak or regenerate.', 'ok');
            }
            window.toastr?.success?.('Image added to chat!', 'CharGram');
        } catch (err) {
            const em = String(err?.message || err);
            if (document.body.contains(statusEl)) setStatus(em, 'err');
            window.toastr?.error?.(em, 'CharGram');
        } finally {
            state.isGenerating = false;
            if (document.body.contains(genBtn)) {
                genBtn.disabled = false;
                genBtn.textContent = 'Generate';
            }
        }
    };

    genBtn.addEventListener('click', () => runModalGeneration(''));
    bd.querySelector('#crp-cm-regen-prompt')?.addEventListener('click', async (e) => {
        const b = e.currentTarget;
        b.disabled = true; b.textContent = 'Regenerating...';
        try {
            setStatus('Regenerating fresh prompt from preset + last 3 messages...');
            let ideaText = '', exprText = '';
            try {
                const bundle = await generatePostBundleWithGemma('');
                ideaText = bundle.idea || '';
                exprText = bundle.expression || '';
            } catch (_) {}
            const prompt = await generateImagePrompt({
                ideaText,
                expression: exprText,
                genMode: 'edit',
                refCount: Math.max(1, state.selectedIds.length),
            });
            state.studioLastPrompt = prompt;
            promptWrap.style.display = 'block';
            promptTextEl.value = prompt;
            const lp = document.getElementById('crp-drawer-last-prompt');
            if (lp) lp.textContent = prompt;
            setStatus('Prompt regenerated! Review/edit it above or tap "Run This Prompt".', 'ok');
        } catch (err) {
            setStatus(String(err?.message || err), 'err');
        } finally {
            b.disabled = false; b.textContent = '↻ Regenerate Prompt';
        }
    });
    bd.querySelector('#crp-cm-use-edited')?.addEventListener('click', () => {
        runModalGeneration(promptTextEl.value.trim());
    });
}

// --- Lasso / Crop / Resize Editor Modal ---
function openEditorModal(item, onDone) {
    document.getElementById('crp-modal-backdrop')?.remove();
    const sourceDataUrl = state.editedDataUrls[item.id] || item.dataUrl;
    let mode = 'crop';
    let resizeMax = 1024;
    let workingImg = null;
    let points = [];
    let cropStart = null;
    let cropEnd = null;
    let isDrawing = false;

    const backdrop = document.createElement('div');
    backdrop.id = 'crp-modal-backdrop';
    backdrop.innerHTML = `
        <div id="crp-modal">
            <div class="crp-header">
                <h3>Edit Reference (Lasso / Crop / Resize)</h3>
                <button class="crp-close" id="crp-ed-close">&times;</button>
            </div>
            <div class="crp-body">
                <div class="crp-editor-wrap">
                    <div class="crp-row-between" style="width:100%;">
                        <div class="crp-row">
                            <button type="button" class="crp-btn crp-btn-sm crp-btn-active" data-mode="crop">Crop Box</button>
                            <button type="button" class="crp-btn crp-btn-sm" data-mode="lasso">Lasso</button>
                            <button type="button" class="crp-btn crp-btn-sm" id="crp-ed-clear">Clear</button>
                        </div>
                        <div class="crp-row">
                            <span style="font-size:12px;color:#a8a8a8;">Resize:</span>
                            <select class="crp-select" id="crp-ed-resize" style="width:auto;padding:5px 8px;">
                                <option value="0">Original</option>
                                <option value="512">512px</option>
                                <option value="768">768px</option>
                                <option value="1024" selected>1024px</option>
                                <option value="1280">1280px</option>
                            </select>
                        </div>
                    </div>
                    <div class="crp-canvas-box">
                        <canvas id="crp-editor-canvas"></canvas>
                    </div>
                    <div class="crp-row-between" style="width:100%;">
                        <span style="font-size:11px;color:#8e8e8e;">Tip: loose head-and-shoulders crop preserves glasses & face best.</span>
                        <div class="crp-row">
                            <button type="button" class="crp-btn crp-btn-sm" id="crp-ed-revert">Revert Original</button>
                            <button type="button" class="crp-btn crp-btn-sm crp-btn-primary" id="crp-ed-apply">Apply</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(backdrop);

    const canvas = backdrop.querySelector('#crp-editor-canvas');
    const c2d = canvas.getContext('2d');

    const redraw = () => {
        if (!workingImg) return;
        c2d.clearRect(0, 0, canvas.width, canvas.height);
        c2d.drawImage(workingImg, 0, 0, canvas.width, canvas.height);
        if (mode === 'lasso' && points.length > 1) {
            c2d.save();
            c2d.strokeStyle = '#0095f6';
            c2d.fillStyle = 'rgba(0,149,246,0.20)';
            c2d.lineWidth = Math.max(2, canvas.width / 250);
            c2d.beginPath();
            c2d.moveTo(points[0].x, points[0].y);
            for (let i = 1; i < points.length; i++) c2d.lineTo(points[i].x, points[i].y);
            if (!isDrawing && points.length > 2) { c2d.closePath(); c2d.fill(); }
            c2d.stroke();
            c2d.restore();
        } else if (mode === 'crop' && cropStart && cropEnd) {
            const x = Math.min(cropStart.x, cropEnd.x);
            const y = Math.min(cropStart.y, cropEnd.y);
            const w = Math.abs(cropEnd.x - cropStart.x);
            const h = Math.abs(cropEnd.y - cropStart.y);
            c2d.save();
            c2d.fillStyle = 'rgba(0,0,0,0.5)';
            c2d.fillRect(0, 0, canvas.width, canvas.height);
            c2d.clearRect(x, y, w, h);
            c2d.drawImage(workingImg, x, y, w, h, x, y, w, h);
            c2d.strokeStyle = '#0095f6';
            c2d.lineWidth = Math.max(2, canvas.width / 250);
            c2d.strokeRect(x, y, w, h);
            c2d.restore();
        }
    };

    const getPt = (e) => {
        const rect = canvas.getBoundingClientRect();
        const cx = e.touches ? e.touches[0].clientX : e.clientX;
        const cy = e.touches ? e.touches[0].clientY : e.clientY;
        return {
            x: Math.max(0, Math.min(canvas.width, (cx - rect.left) * (canvas.width / rect.width))),
            y: Math.max(0, Math.min(canvas.height, (cy - rect.top) * (canvas.height / rect.height))),
        };
    };

    const startDraw = (e) => { e.preventDefault(); isDrawing = true; const pt = getPt(e); if (mode === 'lasso') points = [pt]; else { cropStart = pt; cropEnd = pt; } redraw(); };
    const moveDraw = (e) => { if (!isDrawing) return; e.preventDefault(); const pt = getPt(e); if (mode === 'lasso') points.push(pt); else cropEnd = pt; redraw(); };
    const endDraw = () => { if (!isDrawing) return; isDrawing = false; redraw(); };

    canvas.addEventListener('mousedown', startDraw);
    window.addEventListener('mousemove', moveDraw);
    window.addEventListener('mouseup', endDraw);
    canvas.addEventListener('touchstart', startDraw, { passive: false });
    window.addEventListener('touchmove', moveDraw, { passive: false });
    window.addEventListener('touchend', endDraw);

    const close = () => {
        window.removeEventListener('mousemove', moveDraw);
        window.removeEventListener('mouseup', endDraw);
        window.removeEventListener('touchmove', moveDraw);
        window.removeEventListener('touchend', endDraw);
        backdrop.remove();
    };

    backdrop.querySelector('#crp-ed-close').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
    backdrop.querySelectorAll('[data-mode]').forEach((b) => {
        b.addEventListener('click', () => {
            mode = b.dataset.mode;
            backdrop.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('crp-btn-active', x === b));
            points = []; cropStart = null; cropEnd = null; redraw();
        });
    });
    backdrop.querySelector('#crp-ed-resize').addEventListener('change', (e) => { resizeMax = Number(e.target.value) || 0; });
    backdrop.querySelector('#crp-ed-clear').addEventListener('click', () => { points = []; cropStart = null; cropEnd = null; redraw(); });
    backdrop.querySelector('#crp-ed-revert').addEventListener('click', () => {
        delete state.editedDataUrls[item.id];
        close();
        onDone?.();
    });
    backdrop.querySelector('#crp-ed-apply').addEventListener('click', () => {
        if (!workingImg) return;
        let out = document.createElement('canvas');
        const octx = out.getContext('2d');
        if (mode === 'lasso' && points.length > 2) {
            let minX = canvas.width, minY = canvas.height, maxX = 0, maxY = 0;
            points.forEach((p) => { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); });
            out.width = Math.max(16, Math.round(maxX - minX));
            out.height = Math.max(16, Math.round(maxY - minY));
            octx.beginPath();
            octx.moveTo(points[0].x - minX, points[0].y - minY);
            for (let i = 1; i < points.length; i++) octx.lineTo(points[i].x - minX, points[i].y - minY);
            octx.closePath();
            octx.clip();
            octx.drawImage(workingImg, -minX, -minY, canvas.width, canvas.height);
        } else if (mode === 'crop' && cropStart && cropEnd) {
            const x = Math.round(Math.min(cropStart.x, cropEnd.x));
            const y = Math.round(Math.min(cropStart.y, cropEnd.y));
            const w = Math.max(16, Math.round(Math.abs(cropEnd.x - cropStart.x)));
            const h = Math.max(16, Math.round(Math.abs(cropEnd.y - cropStart.y)));
            out.width = w; out.height = h;
            octx.drawImage(workingImg, x, y, w, h, 0, 0, w, h);
        } else {
            out.width = canvas.width; out.height = canvas.height;
            octx.drawImage(workingImg, 0, 0, canvas.width, canvas.height);
        }
        if (resizeMax > 0) {
            const ms = Math.max(out.width, out.height);
            if (ms !== resizeMax) {
                const s = resizeMax / ms;
                const rc = document.createElement('canvas');
                rc.width = Math.max(32, Math.round((out.width * s) / 8) * 8);
                rc.height = Math.max(32, Math.round((out.height * s) / 8) * 8);
                rc.getContext('2d').drawImage(out, 0, 0, rc.width, rc.height);
                out = rc;
            }
        }
        state.editedDataUrls[item.id] = out.toDataURL('image/png');
        close();
        onDone?.();
    });

    loadImageEl(sourceDataUrl).then((img) => {
        workingImg = img;
        const scale = Math.min(1, 1400 / Math.max(img.width, img.height));
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        redraw();
    });
}

// --- Fullscreen Story Viewer ---
function openStoryViewer(ig, startIdx = 0) {
    if (!ig.stories.length) return;
    document.getElementById('crp-story-viewer')?.remove();
    let idx = Math.max(0, Math.min(ig.stories.length - 1, startIdx));
    const avatarSrc = resolveProfileAvatar(ig);

    const viewer = document.createElement('div');
    viewer.id = 'crp-story-viewer';
    document.body.appendChild(viewer);

    const render = () => {
        const st = ig.stories[idx];
        if (!st) { viewer.remove(); return; }
        viewer.innerHTML = `
            <div class="crp-sv-frame">
                <img class="crp-sv-img" src="${st.dataUrl}" alt="story" />
                <div class="crp-sv-top">
                    <div class="crp-sv-bars">
                        ${ig.stories.map((_, i) => `<div class="crp-sv-bar"><i style="width:${i <= idx ? '100%' : '0%'}"></i></div>`).join('')}
                    </div>
                    <div class="crp-row-between">
                        <div class="crp-row">
                            ${avatarHtml(avatarSrc, ig.profile.displayName, 'crp-ig-post-avatar')}
                            <div>
                                <div class="crp-ig-post-handle">${escHtml(ig.profile.handle)}</div>
                                <div class="crp-ig-post-loc">${timeAgo(st.createdAt)}</div>
                            </div>
                        </div>
                        <div class="crp-row">
                            <button class="crp-ig-icon-btn" id="crp-sv-del" title="Delete story"><i class="fa-solid fa-trash"></i></button>
                            <button class="crp-ig-icon-btn" id="crp-sv-close">&times;</button>
                        </div>
                    </div>
                </div>
                <div class="crp-sv-tap-left" id="crp-sv-prev"></div>
                <div class="crp-sv-tap-right" id="crp-sv-next"></div>
                <div class="crp-sv-bottom">
                    ${st.caption ? `<div class="crp-sv-caption">${escHtml(st.caption)}</div>` : ''}
                    <div class="crp-row">
                        <input class="crp-input" id="crp-sv-reply" placeholder="Reply to story (sends to chat)..." style="flex:1; border-radius:999px; background:rgba(0,0,0,0.6);" />
                        <button class="crp-btn crp-btn-primary crp-btn-sm" id="crp-sv-send">Send</button>
                    </div>
                </div>
            </div>
        `;
        viewer.querySelector('#crp-sv-close').addEventListener('click', () => viewer.remove());
        viewer.querySelector('#crp-sv-prev').addEventListener('click', () => { if (idx > 0) { idx--; render(); } });
        viewer.querySelector('#crp-sv-next').addEventListener('click', () => { if (idx < ig.stories.length - 1) { idx++; render(); } else viewer.remove(); });
        viewer.querySelector('#crp-sv-del').addEventListener('click', async () => {
            ig.stories.splice(idx, 1);
            await saveIgData(ig);
            if (!ig.stories.length) { viewer.remove(); renderIgApp(); return; }
            idx = Math.min(idx, ig.stories.length - 1);
            render();
            renderIgApp();
        });
        viewer.querySelector('#crp-sv-send').addEventListener('click', async () => {
            const val = viewer.querySelector('#crp-sv-reply').value.trim();
            if (!val) return;
            const ctx = getCtx();
            if (ctx?.chat) {
                const msg = {
                    name: ctx.name1 || 'You',
                    is_user: true,
                    is_system: false,
                    send_date: new Date().toISOString(),
                    mes: `[Replied to ${ig.profile.handle}'s Story${st.caption ? ` "${st.caption}"` : ''}:] ${val}`,
                };
                ctx.chat.push(msg);
                ctx.addOneMessage?.(msg);
                await ctx.saveChat?.();
                window.toastr?.success?.('Sent story reply to chat!', 'CharGram');
                viewer.remove();
            }
        });
    };
    render();
}

// --- Post Detail Modal (from Profile Grid) ---
function openPostDetailModal(ig, postId) {
    const post = ig.posts.find((p) => p.id === postId);
    if (!post) return;
    document.getElementById('crp-modal-backdrop')?.remove();
    const backdrop = document.createElement('div');
    backdrop.id = 'crp-modal-backdrop';
    backdrop.innerHTML = `
        <div id="crp-modal">
            <div class="crp-header">
                <h3>@${escHtml(ig.profile.handle)}</h3>
                <button class="crp-close" id="crp-pd-close">&times;</button>
            </div>
            <div class="crp-body" style="padding:0;">
                <div id="crp-pd-slot"></div>
            </div>
        </div>
    `;
    document.body.appendChild(backdrop);
    backdrop.querySelector('#crp-pd-close').addEventListener('click', () => backdrop.remove());
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) backdrop.remove(); });
    const slot = backdrop.querySelector('#crp-pd-slot');
    slot.appendChild(buildPostCardElement(ig, post, () => {
        if (!ig.posts.some((p) => p.id === postId)) backdrop.remove();
        renderIgApp();
    }));
}

// --- Edit Profile Modal ---
function openEditProfileModal(ig) {
    document.getElementById('crp-modal-backdrop')?.remove();
    const backdrop = document.createElement('div');
    backdrop.id = 'crp-modal-backdrop';
    backdrop.innerHTML = `
        <div id="crp-modal">
            <div class="crp-header">
                <h3>Edit Profile</h3>
                <button class="crp-close" id="crp-ep-close">&times;</button>
            </div>
            <div class="crp-body">
                <label class="crp-label">Display Name<input class="crp-input" id="crp-ep-name" value="${escHtml(ig.profile.displayName)}" /></label>
                <label class="crp-label">Handle<input class="crp-input" id="crp-ep-handle" value="${escHtml(ig.profile.handle)}" /></label>
                <label class="crp-label">Status Note (floating bubble)
                    <input class="crp-input" id="crp-ep-note" maxlength="60" value="${escHtml(ig.profile.statusNote || '')}" />
                </label>
                <label class="crp-label">Bio<textarea class="crp-textarea" id="crp-ep-bio">${escHtml(ig.profile.bio || '')}</textarea></label>
                <div class="crp-row">
                    <label class="crp-label" style="flex:1;">Followers<input class="crp-input" id="crp-ep-followers" type="number" value="${Number(ig.profile.followers) || 0}" /></label>
                    <label class="crp-label" style="flex:1;">Following<input class="crp-input" id="crp-ep-following" type="number" value="${Number(ig.profile.following) || 0}" /></label>
                </div>
                <div>
                    <span class="crp-label">Choose Profile Avatar from Reference Library</span>
                    <div class="crp-gallery" id="crp-ep-avatars" style="max-height:130px;"></div>
                </div>
                <div class="crp-row-between">
                    <button type="button" class="crp-btn crp-btn-sm" id="crp-ep-gen-bio">✨ AI Bio & Note (Gemma 4)</button>
                    <button type="button" class="crp-btn crp-btn-primary" id="crp-ep-save">Save</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(backdrop);

    let chosenAvatar = ig.profile.avatarRefId || '';
    const avGrid = backdrop.querySelector('#crp-ep-avatars');
    const drawAvatars = () => {
        avGrid.innerHTML = `<div class="crp-thumb ${!chosenAvatar ? 'selected' : ''}" style="display:flex;align-items:center;justify-content:center;font-size:11px;color:#ccc;">Default</div>`;
        avGrid.firstChild.addEventListener('click', () => { chosenAvatar = ''; drawAvatars(); });
        state.library.forEach((item) => {
            const d = document.createElement('div');
            d.className = `crp-thumb ${chosenAvatar === item.id ? 'selected' : ''}`;
            d.innerHTML = `<img src="${state.editedDataUrls[item.id] || item.dataUrl}" />`;
            d.addEventListener('click', () => { chosenAvatar = item.id; drawAvatars(); });
            avGrid.appendChild(d);
        });
    };
    drawAvatars();

    backdrop.querySelector('#crp-ep-close').addEventListener('click', () => backdrop.remove());
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) backdrop.remove(); });
    backdrop.querySelector('#crp-ep-gen-bio').addEventListener('click', async () => {
        const b = backdrop.querySelector('#crp-ep-gen-bio');
        b.disabled = true; b.textContent = 'Generating...';
        try {
            const [bio, note] = await Promise.all([generateBioWithGemma(), generateStatusNoteWithGemma()]);
            if (bio) backdrop.querySelector('#crp-ep-bio').value = bio;
            if (note) backdrop.querySelector('#crp-ep-note').value = note;
        } catch (err) {
            window.toastr?.error?.(err.message, 'CharGram');
        } finally {
            b.disabled = false; b.textContent = '✨ AI Bio & Note (Gemma 4)';
        }
    });
    backdrop.querySelector('#crp-ep-save').addEventListener('click', async () => {
        ig.profile.displayName = backdrop.querySelector('#crp-ep-name').value.trim() || ig.profile.displayName;
        ig.profile.handle = backdrop.querySelector('#crp-ep-handle').value.trim().replace(/^@/, '') || ig.profile.handle;
        ig.profile.statusNote = backdrop.querySelector('#crp-ep-note').value.trim();
        ig.profile.statusUpdatedAt = Date.now();
        ig.profile.bio = backdrop.querySelector('#crp-ep-bio').value.trim();
        ig.profile.followers = Number(backdrop.querySelector('#crp-ep-followers').value) || 0;
        ig.profile.following = Number(backdrop.querySelector('#crp-ep-following').value) || 0;
        ig.profile.avatarRefId = chosenAvatar;
        await saveIgData(ig);
        backdrop.remove();
        renderIgApp();
    });
}

// --- Post Card Component ---
function buildPostCardElement(ig, post, onUpdate) {
    const avatarSrc = resolveProfileAvatar(ig);
    const el = document.createElement('div');
    el.className = 'crp-ig-post';
    const comments = Array.isArray(post.comments) ? post.comments : [];

    el.innerHTML = `
        <div class="crp-ig-post-hdr">
            <div class="crp-ig-post-user" data-act="profile">
                ${avatarHtml(avatarSrc, ig.profile.displayName, 'crp-ig-post-avatar')}
                <div>
                    <div class="crp-ig-post-handle">${escHtml(ig.profile.handle)}</div>
                    ${post.location ? `<div class="crp-ig-post-loc">${escHtml(post.location)}</div>` : ''}
                </div>
            </div>
            <div class="crp-row">
                <button class="crp-ig-icon-btn" data-act="to-story" title="Copy to Story" style="font-size:14px;"><i class="fa-solid fa-circle-plus"></i></button>
                <button class="crp-ig-icon-btn" data-act="delete" title="Delete Post" style="font-size:14px;"><i class="fa-solid fa-trash"></i></button>
            </div>
        </div>
        <div class="crp-ig-post-media">
            <img src="${post.dataUrl}" alt="post" />
        </div>
        <div class="crp-ig-post-actions">
            <div class="crp-row">
                <button class="crp-ig-icon-btn crp-ig-like ${post.liked ? 'liked' : ''}" data-act="like" title="Like">
                    <i class="fa-${post.liked ? 'solid' : 'regular'} fa-heart"></i>
                </button>
                <button class="crp-ig-icon-btn" data-act="ai-comments" title="Generate AI Comments">
                    <i class="fa-regular fa-comment"></i>
                </button>
                <button class="crp-ig-icon-btn" data-act="share-chat" title="Share to Chat">
                    <i class="fa-regular fa-paper-plane"></i>
                </button>
            </div>
            <a class="crp-ig-icon-btn" href="${post.dataUrl}" download="chargram_${post.id}.png" title="Download">
                <i class="fa-solid fa-download" style="font-size:15px;"></i>
            </a>
        </div>
        <div class="crp-ig-post-meta">
            <div class="crp-ig-likes">${Number(post.likes) || 0} likes</div>
            ${post.caption ? `<div class="crp-ig-caption"><b>${escHtml(ig.profile.handle)}</b>${escHtml(post.caption)}</div>` : ''}
            <div class="crp-ig-comments">
                ${comments.map((c) => `
                    <div class="crp-ig-comment">
                        <span><b>${escHtml(c.author)}</b>${escHtml(c.text)}</span>
                        <button class="crp-ig-comment-del" data-cid="${escHtml(c.id)}" title="Delete">&times;</button>
                    </div>
                `).join('')}
            </div>
            <div class="crp-ig-time">${timeAgo(post.createdAt)}</div>
            ${post.prompt ? `<details style="margin-top:4px;"><summary style="font-size:10px;color:#777;cursor:pointer;">Show prompt used</summary><div style="font-size:11px;color:#cfcfcf;background:#0d0d0d;padding:6px 8px;border-radius:6px;margin-top:3px;white-space:pre-wrap;word-break:break-word;">${escHtml(post.prompt)}</div></details>` : ''}
            <div class="crp-ig-comment-form" style="margin-top:6px;">
                <input type="text" data-act="ai-comment-dir" placeholder="Type of comments to generate (optional, e.g. teasing / hype / asking location)..." style="font-size:11px; color:#bdbdbd;" />
                <button type="button" class="crp-btn crp-btn-sm" data-act="ai-comments-gen" title="Generate follower comments matching your direction">✨ Comments</button>
            </div>
            <div class="crp-ig-comment-form">
                <input type="text" data-act="comment-input" placeholder="Add a comment..." />
                <button type="button" class="crp-btn crp-btn-sm" data-act="comment-send">Post</button>
            </div>
        </div>
    `;

    el.querySelector('[data-act="profile"]')?.addEventListener('click', () => { state.activeTab = 'profile'; renderIgApp(); });
    el.querySelector('[data-act="like"]')?.addEventListener('click', async () => {
        post.liked = !post.liked;
        post.likes = Math.max(0, (Number(post.likes) || 0) + (post.liked ? 1 : -1));
        await saveIgData(ig);
        onUpdate?.();
    });
    el.querySelector('[data-act="to-story"]')?.addEventListener('click', async () => {
        ig.stories.unshift({ id: uid('story'), dataUrl: post.dataUrl, caption: post.caption, prompt: post.prompt, createdAt: Date.now() });
        await saveIgData(ig);
        window.toastr?.success?.('Added to active Story!', 'CharGram');
        onUpdate?.();
    });
    el.querySelector('[data-act="delete"]')?.addEventListener('click', async () => {
        ig.posts = ig.posts.filter((p) => p.id !== post.id);
        await saveIgData(ig);
        onUpdate?.();
    });
    el.querySelector('[data-act="share-chat"]')?.addEventListener('click', async () => {
        await insertImageIntoChat(post.dataUrl, `[Shared IG Post — ${ig.profile.handle}: ${post.caption || ''}]`);
        window.toastr?.success?.('Shared post to chat!', 'CharGram');
    });
    const runAiComments = async (btn) => {
        const dirInp = el.querySelector('[data-act="ai-comment-dir"]');
        const dir = dirInp ? dirInp.value.trim() : '';
        if (btn) btn.style.opacity = '0.4';
        try {
            const newComments = await generateAiCommentsForPost(post, '', dir);
            post.comments = [...comments, ...newComments.map((c) => ({ id: uid('c'), author: c.author || 'friend', text: c.text, isUser: false, createdAt: Date.now() }))];
            await saveIgData(ig);
            onUpdate?.();
        } catch (err) {
            window.toastr?.error?.(err.message, 'CharGram');
        } finally {
            if (btn) btn.style.opacity = '1';
        }
    };
    el.querySelector('[data-act="ai-comments"]')?.addEventListener('click', (e) => runAiComments(e.currentTarget));
    el.querySelector('[data-act="ai-comments-gen"]')?.addEventListener('click', (e) => runAiComments(e.currentTarget));
    el.querySelector('[data-act="ai-comment-dir"]')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runAiComments(null); });
    el.querySelectorAll('.crp-ig-comment-del').forEach((b) => {
        b.addEventListener('click', async () => {
            const cid = b.dataset.cid;
            post.comments = (post.comments || []).filter((c) => c.id !== cid);
            await saveIgData(ig);
            onUpdate?.();
        });
    });
    const sendComment = async () => {
        const inp = el.querySelector('[data-act="comment-input"]');
        const txt = inp.value.trim();
        if (!txt) return;
        const ctx = getCtx();
        post.comments = post.comments || [];
        post.comments.push({ id: uid('c'), author: ctx?.name1 || 'you', text: txt, isUser: true, createdAt: Date.now() });
        inp.value = '';
        await saveIgData(ig);
        onUpdate?.();
        if (getSettings().autoReplyComments) {
            try {
                const replies = await generateAiCommentsForPost(post, txt);
                if (replies.length) {
                    post.comments.push({ id: uid('c'), author: ig.profile.handle, text: replies[0].text, isUser: false, createdAt: Date.now() });
                    await saveIgData(ig);
                    onUpdate?.();
                }
            } catch (_) {}
        }
    };
    el.querySelector('[data-act="comment-send"]')?.addEventListener('click', sendComment);
    el.querySelector('[data-act="comment-input"]')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendComment(); });

    return el;
}

// --- Full Instagram App Views ---
async function openInstagramApp(initialTab) {
    if (initialTab) state.activeTab = initialTab;
    state.library = await dbLoadAllImages();
    const settings = getSettings();
    if (!state.selectedIds.length && Array.isArray(settings.selectedIds) && settings.selectedIds.length) {
        state.selectedIds = settings.selectedIds.filter((id) => state.library.some((x) => x.id === id)).slice(0, MAX_REFS);
    }

    if (!document.getElementById('crp-ig-backdrop')) {
        const bd = document.createElement('div');
        bd.id = 'crp-ig-backdrop';
        bd.innerHTML = `<div id="crp-ig-app"></div>`;
        document.body.appendChild(bd);
    }
    await renderIgApp();
}

function closeInstagramApp() {
    document.getElementById('crp-ig-backdrop')?.remove();
}

async function renderIgApp() {
    const app = document.getElementById('crp-ig-app');
    if (!app) return;

    const settings = getSettings();
    const ig = await loadIgData();
    const avatarSrc = resolveProfileAvatar(ig);
    const draftsCount = ig.drafts.length;

    app.innerHTML = `
        <div class="crp-ig-topbar">
            <div class="crp-ig-wordmark"><i class="fa-brands fa-instagram"></i> CharGram</div>
            <div class="crp-row">
                <button class="crp-ig-icon-btn" id="crp-ig-top-create" title="Create Post / Story"><i class="fa-regular fa-square-plus"></i></button>
                <button class="crp-ig-icon-btn" id="crp-ig-top-close" title="Close">&times;</button>
            </div>
        </div>
        <div class="crp-ig-main" id="crp-ig-main"></div>
        <div class="crp-ig-nav">
            <button class="crp-ig-nav-btn ${state.activeTab === 'feed' ? 'active' : ''}" data-tab="feed">
                <i class="fa-solid fa-house"></i><span>Feed</span>
            </button>
            <button class="crp-ig-nav-btn ${state.activeTab === 'studio' ? 'active' : ''}" data-tab="studio">
                <i class="fa-solid fa-wand-magic-sparkles"></i><span>Studio</span>
                ${draftsCount ? `<span class="crp-ig-dot">${draftsCount}</span>` : ''}
            </button>
            <button class="crp-ig-nav-btn ${state.activeTab === 'profile' ? 'active' : ''}" data-tab="profile">
                <i class="fa-solid fa-user"></i><span>Profile</span>
            </button>
            <button class="crp-ig-nav-btn ${state.activeTab === 'settings' ? 'active' : ''}" data-tab="settings">
                <i class="fa-solid fa-gear"></i><span>Settings</span>
            </button>
        </div>
    `;

    app.querySelector('#crp-ig-top-close').addEventListener('click', closeInstagramApp);
    app.querySelector('#crp-ig-top-create').addEventListener('click', () => { state.activeTab = 'studio'; renderIgApp(); });
    app.querySelectorAll('.crp-ig-nav-btn').forEach((b) => {
        b.addEventListener('click', () => { state.activeTab = b.dataset.tab; renderIgApp(); });
    });

    const main = app.querySelector('#crp-ig-main');
    if (state.activeTab === 'feed') renderFeedTab(main, ig, avatarSrc);
    else if (state.activeTab === 'profile') renderProfileTab(main, ig, avatarSrc);
    else if (state.activeTab === 'studio') renderStudioTab(main, ig, settings);
    else renderSettingsTab(main, ig, settings);
}

function renderFeedTab(main, ig, avatarSrc) {
    const tray = document.createElement('div');
    tray.className = 'crp-ig-stories-tray';

    const charStoryChip = document.createElement('div');
    charStoryChip.className = 'crp-ig-story-chip';
    charStoryChip.innerHTML = `
        ${ig.profile.statusNote ? `<div class="crp-ig-note-pill">${escHtml(ig.profile.statusNote)}</div>` : ''}
        <div class="crp-ig-avatar-ring ${ig.stories.length ? 'has-story' : ''}">
            ${avatarHtml(avatarSrc, ig.profile.displayName, '')}
            ${!ig.stories.length ? `<span class="crp-ig-story-plus">+</span>` : ''}
        </div>
        <div class="crp-ig-story-name">${escHtml(ig.profile.handle)}</div>
    `;
    charStoryChip.addEventListener('click', () => {
        if (ig.stories.length) openStoryViewer(ig, 0);
        else { state.activeTab = 'studio'; renderIgApp(); }
    });
    tray.appendChild(charStoryChip);

    const newStoryChip = document.createElement('div');
    newStoryChip.className = 'crp-ig-story-chip';
    newStoryChip.innerHTML = `
        <div class="crp-ig-avatar-ring" style="background:#1c1c1c;border:1px dashed #444;">
            <i class="fa-solid fa-plus" style="font-size:20px;color:#0095f6;"></i>
        </div>
        <div class="crp-ig-story-name">New Post</div>
    `;
    newStoryChip.addEventListener('click', () => { state.activeTab = 'studio'; renderIgApp(); });
    tray.appendChild(newStoryChip);

    main.appendChild(tray);

    if (!ig.posts.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'padding:44px 20px; text-align:center; color:#8e8e8e; display:flex; flex-direction:column; gap:12px; align-items:center;';
        empty.innerHTML = `
            <i class="fa-brands fa-instagram" style="font-size:44px; opacity:0.4;"></i>
            <div style="font-size:14px;">No posts yet for <b>@${escHtml(ig.profile.handle)}</b>.</div>
            <button class="crp-btn crp-btn-ig" id="crp-empty-create">Create First Post or Story</button>
        `;
        empty.querySelector('#crp-empty-create').addEventListener('click', () => { state.activeTab = 'studio'; renderIgApp(); });
        main.appendChild(empty);
        return;
    }

    ig.posts.forEach((post) => {
        main.appendChild(buildPostCardElement(ig, post, () => renderIgApp()));
    });
}

function renderProfileTab(main, ig, avatarSrc) {
    const wrap = document.createElement('div');
    wrap.className = 'crp-ig-profile-wrap';
    wrap.innerHTML = `
        <div class="crp-ig-profile-top">
            <div class="crp-ig-profile-avatar-box" id="crp-pf-avatar">
                <div class="crp-ig-avatar-ring ${ig.stories.length ? 'has-story' : ''}">
                    ${avatarHtml(avatarSrc, ig.profile.displayName, '')}
                </div>
            </div>
            <div class="crp-ig-stats">
                <div class="crp-ig-stat"><b>${ig.posts.length.toLocaleString()}</b><span>Posts</span></div>
                <div class="crp-ig-stat"><b>${(Number(ig.profile.followers) || 0).toLocaleString()}</b><span>Followers</span></div>
                <div class="crp-ig-stat"><b>${(Number(ig.profile.following) || 0).toLocaleString()}</b><span>Following</span></div>
            </div>
        </div>
        <div class="crp-ig-bio">
            <div class="crp-ig-bio-name">${escHtml(ig.profile.displayName)}</div>
            <div style="color:#8e8e8e;font-size:12px;">@${escHtml(ig.profile.handle)}</div>
            <div style="margin-top:4px; white-space:pre-wrap;">${escHtml(ig.profile.bio || '')}</div>
        </div>
        <div class="crp-ig-note-card">
            <div>
                <div style="font-size:10px;color:#8e8e8e;text-transform:uppercase;margin-bottom:2px;">Status Note</div>
                <div>${escHtml(ig.profile.statusNote || 'No status yet — tap refresh!')}</div>
            </div>
            <button class="crp-btn crp-btn-sm" id="crp-pf-refresh-note" title="Generate status note with Gemma 4">✨</button>
        </div>
        <div class="crp-row">
            <button class="crp-btn" style="flex:1;" id="crp-pf-edit">Edit Profile</button>
            <button class="crp-btn crp-btn-ig" style="flex:1;" id="crp-pf-new">Create Post / Story</button>
        </div>
        <div style="font-size:11px;color:#8e8e8e;border-top:1px solid #222;padding-top:10px;text-transform:uppercase;letter-spacing:0.6px;">
            Posts Grid (${ig.posts.length}) · Stories (${ig.stories.length})
        </div>
        <div class="crp-ig-grid" id="crp-pf-grid"></div>
    `;
    main.appendChild(wrap);

    wrap.querySelector('#crp-pf-avatar').addEventListener('click', () => {
        if (ig.stories.length) openStoryViewer(ig, 0);
        else openEditProfileModal(ig);
    });
    wrap.querySelector('#crp-pf-edit').addEventListener('click', () => openEditProfileModal(ig));
    wrap.querySelector('#crp-pf-new').addEventListener('click', () => { state.activeTab = 'studio'; renderIgApp(); });
    wrap.querySelector('#crp-pf-refresh-note').addEventListener('click', async (e) => {
        const b = e.currentTarget;
        b.disabled = true; b.textContent = '...';
        try {
            const note = await generateStatusNoteWithGemma();
            ig.profile.statusNote = note;
            ig.profile.statusUpdatedAt = Date.now();
            await saveIgData(ig);
            renderIgApp();
        } catch (err) {
            window.toastr?.error?.(err.message, 'CharGram');
            b.disabled = false; b.textContent = '✨';
        }
    });

    const grid = wrap.querySelector('#crp-pf-grid');
    if (!ig.posts.length && !ig.stories.length) {
        grid.innerHTML = `<div class="crp-empty">No posts or stories yet.</div>`;
        return;
    }
    ig.posts.forEach((p) => {
        const tile = document.createElement('div');
        tile.className = 'crp-ig-grid-tile';
        tile.innerHTML = `<img src="${p.dataUrl}" />`;
        tile.addEventListener('click', () => openPostDetailModal(ig, p.id));
        grid.appendChild(tile);
    });
    ig.stories.forEach((s, i) => {
        const tile = document.createElement('div');
        tile.className = 'crp-ig-grid-tile';
        tile.innerHTML = `<img src="${s.dataUrl}" /><span class="crp-ig-grid-badge">Story</span>`;
        tile.addEventListener('click', () => openStoryViewer(ig, i));
        grid.appendChild(tile);
    });
}

function renderStudioTab(main, ig, settings) {
    const wrap = document.createElement('div');
    wrap.className = 'crp-ig-studio';

    wrap.innerHTML = `
        <div class="crp-ig-card">
            <div class="crp-ig-card-title">
                <span>1. Reference Photos (pick 1–3)</span>
                <div class="crp-row">
                    <input type="file" id="crp-st-file" accept="image/*" multiple style="display:none;" />
                    <button type="button" class="crp-btn crp-btn-sm" id="crp-st-add">+ Add</button>
                </div>
            </div>
            <div class="crp-gallery" id="crp-st-gallery" style="max-height:170px;"></div>
        </div>

        <div class="crp-ig-card">
            <div class="crp-ig-card-title">
                <span>2. What is she posting? (Post / Story Studio)</span>
                <button type="button" class="crp-btn crp-btn-sm" id="crp-st-ai-idea">✨ Gemma 4 Idea & Caption</button>
            </div>
            <textarea class="crp-textarea" id="crp-st-idea" placeholder="Describe the action, outfit, place, mood (leave blank to use the latest chat scene)...">${escHtml(state.studioIdea)}</textarea>
            <div>
                <span class="crp-label">Facial Expression (accurate expression lock)</span>
                <div class="crp-chips" id="crp-st-expr-chips"></div>
            </div>
            <div>
                <span class="crp-label">Format</span>
                <div class="crp-seg" id="crp-st-fmt">
                    <button type="button" class="crp-seg-btn ${settings.formatPreset === 'post' ? 'active' : ''}" data-fmt="post">Post 4:5</button>
                    <button type="button" class="crp-seg-btn ${settings.formatPreset === 'square' ? 'active' : ''}" data-fmt="square">Square 1:1</button>
                    <button type="button" class="crp-seg-btn ${settings.formatPreset === 'story' ? 'active' : ''}" data-fmt="story">Story 9:16</button>
                </div>
            </div>
            <div class="crp-seg-2">
                <button type="button" class="crp-seg-btn ${settings.genMode === 'edit' ? 'active' : ''}" id="crp-st-mode-edit" title="Exact local ImageEdit match: keeps face & glasses identical">Face+Glasses Lock (Local Match)</button>
                <button type="button" class="crp-seg-btn ${settings.genMode === 'new_scene' ? 'active' : ''}" id="crp-st-mode-scene" title="Looser reference without VAE latent lock">Loose Reference</button>
            </div>
            <div class="crp-seg-2">
                <button type="button" class="crp-seg-btn ${settings.qualityMode === 'turbo' ? 'active' : ''}" id="crp-st-q-turbo">Fast Turbo (8 step)</button>
                <button type="button" class="crp-seg-btn ${settings.qualityMode === 'detail' ? 'active' : ''}" id="crp-st-q-detail">High Detail (20 step)</button>
            </div>
            <div>
                <span class="crp-label">Caption Style (uses Lorebooks + Persona + Chat Scenario)</span>
                <div class="crp-seg-2">
                    <button type="button" class="crp-seg-btn ${settings.captionStyle !== 'prose' ? 'active' : ''}" id="crp-st-cap-story">Story (Short IG)</button>
                    <button type="button" class="crp-seg-btn ${settings.captionStyle === 'prose' ? 'active' : ''}" id="crp-st-cap-prose">Prose (Narrative)</button>
                </div>
            </div>
            <div class="crp-row">
                <input class="crp-input" id="crp-st-caption" placeholder="Caption (editable before posting)..." value="${escHtml(state.studioCaption)}" style="flex:2;" />
                <input class="crp-input" id="crp-st-loc" placeholder="Location" value="${escHtml(state.studioLocation)}" style="flex:1;min-width:110px;" />
            </div>
            <div class="crp-row">
                <button type="button" class="crp-btn crp-btn-ig" id="crp-st-gen" style="flex:1;" ${state.isGenerating ? 'disabled' : ''}>
                    ${state.isGenerating ? 'Generating...' : '✨ Generate Picture'}
                </button>
                ${state.isGenerating ? `<button type="button" class="crp-btn crp-btn-danger" id="crp-st-cancel">Cancel</button>` : ''}
            </div>
            <div class="crp-status ${state.studioStatus.cls}" id="crp-st-status">${escHtml(state.studioStatus.msg)}</div>
        </div>

        <div id="crp-st-preview-slot"></div>
        <div id="crp-st-drafts-slot"></div>
    `;
    main.appendChild(wrap);

    const setStatus = (msg, cls = '') => {
        state.studioStatus = { msg, cls };
        const el = wrap.querySelector('#crp-st-status');
        if (el) { el.textContent = msg; el.className = `crp-status ${cls}`.trim(); }
    };

    // Gallery
    const gal = wrap.querySelector('#crp-st-gallery');
    const drawGal = () => {
        gal.innerHTML = '';
        if (!state.library.length) {
            gal.innerHTML = `<div class="crp-empty">Tap <b>+ Add</b> to save reference photos permanently.</div>`;
            return;
        }
        state.library.forEach((item) => {
            const idx = state.selectedIds.indexOf(item.id);
            const card = document.createElement('div');
            card.className = `crp-thumb ${idx >= 0 ? 'selected' : ''}`;
            card.innerHTML = `
                <img src="${state.editedDataUrls[item.id] || item.dataUrl}" />
                ${idx >= 0 ? `<span class="crp-thumb-badge">${idx + 1}</span>` : ''}
                <div class="crp-thumb-actions">
                    <button type="button" class="crp-thumb-mini edit">Edit</button>
                    <button type="button" class="crp-thumb-mini del">&times;</button>
                </div>
            `;
            card.addEventListener('click', (e) => {
                if (e.target.closest('.crp-thumb-mini')) return;
                const i = state.selectedIds.indexOf(item.id);
                if (i >= 0) state.selectedIds.splice(i, 1);
                else if (state.selectedIds.length < MAX_REFS) state.selectedIds.push(item.id);
                else setStatus(`Max ${MAX_REFS} reference photos selected.`, 'err');
                settings.selectedIds = [...state.selectedIds];
                saveSettings();
                drawGal();
            });
            card.querySelector('.edit').addEventListener('click', (e) => {
                e.stopPropagation();
                openEditorModal(item, () => drawGal());
            });
            card.querySelector('.del').addEventListener('click', async (e) => {
                e.stopPropagation();
                await dbDeleteImage(item.id);
                state.library = state.library.filter((x) => x.id !== item.id);
                state.selectedIds = state.selectedIds.filter((id) => id !== item.id);
                delete state.editedDataUrls[item.id];
                settings.selectedIds = [...state.selectedIds];
                saveSettings();
                drawGal();
            });
            gal.appendChild(card);
        });
    };
    drawGal();

    // Add images
    const fileInp = wrap.querySelector('#crp-st-file');
    wrap.querySelector('#crp-st-add').addEventListener('click', () => fileInp.click());
    fileInp.addEventListener('change', async () => {
        const files = Array.from(fileInp.files || []);
        for (const f of files) {
            const rec = { id: uid('ref'), name: f.name, dataUrl: await fileToDataUrl(f), createdAt: Date.now() };
            await dbPutImage(rec);
            state.library.unshift(rec);
            if (state.selectedIds.length < MAX_REFS) state.selectedIds.push(rec.id);
        }
        settings.selectedIds = [...state.selectedIds];
        saveSettings();
        fileInp.value = '';
        drawGal();
        setStatus(`Added ${files.length} photo(s) to your permanent library.`, 'ok');
    });

    // Expression chips
    const chipsBox = wrap.querySelector('#crp-st-expr-chips');
    EXPRESSION_CHIPS.forEach((chip) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `crp-chip ${state.studioExpression === chip.id ? 'active' : ''}`;
        b.textContent = chip.label;
        b.addEventListener('click', () => {
            state.studioExpression = chip.id;
            chipsBox.querySelectorAll('.crp-chip').forEach((x) => x.classList.remove('active'));
            b.classList.add('active');
        });
        chipsBox.appendChild(b);
    });

    // Persist inputs
    wrap.querySelector('#crp-st-idea').addEventListener('input', (e) => { state.studioIdea = e.target.value; });
    wrap.querySelector('#crp-st-caption').addEventListener('input', (e) => { state.studioCaption = e.target.value; });
    wrap.querySelector('#crp-st-loc').addEventListener('input', (e) => { state.studioLocation = e.target.value; });

    wrap.querySelectorAll('[data-fmt]').forEach((b) => {
        b.addEventListener('click', () => {
            settings.formatPreset = b.dataset.fmt; saveSettings();
            wrap.querySelectorAll('[data-fmt]').forEach((x) => x.classList.toggle('active', x === b));
        });
    });
    wrap.querySelector('#crp-st-mode-scene').addEventListener('click', () => { settings.genMode = 'new_scene'; saveSettings(); renderIgApp(); });
    wrap.querySelector('#crp-st-mode-edit').addEventListener('click', () => { settings.genMode = 'edit'; saveSettings(); renderIgApp(); });
    wrap.querySelector('#crp-st-q-turbo').addEventListener('click', () => { settings.qualityMode = 'turbo'; saveSettings(); renderIgApp(); });
    wrap.querySelector('#crp-st-q-detail').addEventListener('click', () => { settings.qualityMode = 'detail'; saveSettings(); renderIgApp(); });
    wrap.querySelector('#crp-st-cap-story').addEventListener('click', () => { settings.captionStyle = 'story'; saveSettings(); renderIgApp(); });
    wrap.querySelector('#crp-st-cap-prose').addEventListener('click', () => { settings.captionStyle = 'prose'; saveSettings(); renderIgApp(); });

    // Gemma 4 Idea & Caption
    wrap.querySelector('#crp-st-ai-idea').addEventListener('click', async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        setStatus('Asking Gemma 4 for a fresh Post/Story idea & caption...');
        try {
            const bundle = await generatePostBundleWithGemma(state.studioIdea);
            state.studioIdea = bundle.idea;
            state.studioCaption = bundle.caption;
            state.studioLocation = bundle.location;
            if (bundle.format) settings.formatPreset = bundle.format;
            if (bundle.expression) state.studioExpression = bundle.expression;
            saveSettings();
            setStatus(`Idea ready (${bundle.format.toUpperCase()})! Tap Generate Picture.`, 'ok');
            renderIgApp();
        } catch (err) {
            setStatus(String(err?.message || err), 'err');
        } finally {
            b.disabled = false;
        }
    });

    // Generate Picture -> creates a Draft Review Card (YOU decide Post / Story / Chat / Discard)
    wrap.querySelector('#crp-st-cancel')?.addEventListener('click', () => { state.activePollAbort = true; });
    wrap.querySelector('#crp-st-gen').addEventListener('click', async () => {
        if (!state.selectedIds.length) {
            setStatus('Select at least 1 reference photo first.', 'err');
            return;
        }
        if (!normalizeBaseUrl(settings.comfyUrl)) {
            setStatus('Set your ComfyUI URL in the Settings tab first.', 'err');
            return;
        }
        state.isGenerating = true;
        renderIgApp();
        try {
            setStatus('Writing precise English prompt (face & glasses locked, no age)...');
            const prompt = await generateImagePrompt({
                ideaText: state.studioIdea,
                expression: state.studioExpression,
                genMode: settings.genMode,
                refCount: state.selectedIds.length,
            });
            state.studioLastPrompt = prompt;
            const { outDataUrl, dims } = await executeComfyGeneration({
                refIds: state.selectedIds,
                promptText: prompt,
                formatPreset: settings.formatPreset,
                genMode: settings.genMode,
                qualityMode: settings.qualityMode,
                onStatus: (s) => setStatus(s),
            });
            const draft = {
                id: uid('draft'),
                dataUrl: outDataUrl,
                caption: state.studioCaption,
                location: state.studioLocation,
                prompt,
                format: settings.formatPreset,
                createdAt: Date.now(),
            };
            ig.drafts.unshift(draft);
            await saveIgData(ig);
            state.studioPreview = draft;
            setStatus(`Done (${dims.width}×${dims.height})! Choose Publish to Post, Story, Chat, or Keep as Draft.`, 'ok');
        } catch (err) {
            setStatus(String(err?.message || err), 'err');
        } finally {
            state.isGenerating = false;
            renderIgApp();
        }
    });

    // Latest Preview Review Card
    const prevSlot = wrap.querySelector('#crp-st-preview-slot');
    const previewDraft = state.studioPreview && ig.drafts.find((d) => d.id === state.studioPreview.id);
    if (previewDraft) {
        prevSlot.appendChild(buildDraftCardElement(ig, previewDraft, true));
    }

    // Saved Unpublished Drafts
    const draftsSlot = wrap.querySelector('#crp-st-drafts-slot');
    const others = ig.drafts.filter((d) => !previewDraft || d.id !== previewDraft.id);
    if (others.length) {
        const hdr = document.createElement('div');
        hdr.style.cssText = 'font-size:12px;color:#a8a8a8;font-weight:600;margin-top:4px;';
        hdr.textContent = `Unpublished Drafts (${others.length})`;
        draftsSlot.appendChild(hdr);
        others.forEach((d) => draftsSlot.appendChild(buildDraftCardElement(ig, d, false)));
    }
}

function buildDraftCardElement(ig, draft, isLatest) {
    const card = document.createElement('div');
    card.className = 'crp-draft-card';
    card.innerHTML = `
        <div class="crp-row-between">
            <span style="font-size:12px;font-weight:700;color:#fff;">${isLatest ? 'Generated Preview — Decide Where to Put It' : 'Saved Draft'}</span>
            <span style="font-size:11px;color:#8e8e8e;">${timeAgo(draft.createdAt)}</span>
        </div>
        <img src="${draft.dataUrl}" alt="draft" />
        <input class="crp-input" data-act="cap" placeholder="Caption..." value="${escHtml(draft.caption || '')}" />
        <input class="crp-input" data-act="loc" placeholder="Location..." value="${escHtml(draft.location || '')}" />
        <details>
            <summary style="font-size:11px;color:#8e8e8e;cursor:pointer;">View exact ComfyUI prompt used</summary>
            <div style="font-size:11px;color:#ccc;background:#0d0d0d;padding:8px;border-radius:6px;margin-top:4px;white-space:pre-wrap;">${escHtml(draft.prompt || '')}</div>
        </details>
        <div class="crp-row">
            <button type="button" class="crp-btn crp-btn-primary crp-btn-sm" data-act="pub-post" style="flex:1;">Publish Post</button>
            <button type="button" class="crp-btn crp-btn-ig crp-btn-sm" data-act="pub-story" style="flex:1;">Publish Story</button>
        </div>
        <div class="crp-row">
            <button type="button" class="crp-btn crp-btn-sm" data-act="send-chat" style="flex:1;">Send to Chat</button>
            <button type="button" class="crp-btn crp-btn-danger crp-btn-sm" data-act="discard">Discard</button>
        </div>
    `;
    const syncMeta = () => {
        draft.caption = card.querySelector('[data-act="cap"]').value.trim();
        draft.location = card.querySelector('[data-act="loc"]').value.trim();
    };
    card.querySelector('[data-act="pub-post"]').addEventListener('click', async () => {
        syncMeta();
        ig.posts.unshift({
            id: uid('post'),
            dataUrl: draft.dataUrl,
            caption: draft.caption,
            location: draft.location,
            prompt: draft.prompt,
            likes: Math.floor(15 + Math.random() * 80),
            liked: false,
            createdAt: Date.now(),
            comments: [],
        });
        ig.drafts = ig.drafts.filter((d) => d.id !== draft.id);
        if (state.studioPreview?.id === draft.id) state.studioPreview = null;
        await saveIgData(ig);
        window.toastr?.success?.('Published to Instagram Feed!', 'CharGram');
        state.activeTab = 'feed';
        renderIgApp();
    });
    card.querySelector('[data-act="pub-story"]').addEventListener('click', async () => {
        syncMeta();
        ig.stories.unshift({ id: uid('story'), dataUrl: draft.dataUrl, caption: draft.caption, prompt: draft.prompt, createdAt: Date.now() });
        ig.drafts = ig.drafts.filter((d) => d.id !== draft.id);
        if (state.studioPreview?.id === draft.id) state.studioPreview = null;
        await saveIgData(ig);
        window.toastr?.success?.('Published to Stories!', 'CharGram');
        state.activeTab = 'feed';
        renderIgApp();
    });
    card.querySelector('[data-act="send-chat"]').addEventListener('click', async () => {
        syncMeta();
        await insertImageIntoChat(draft.dataUrl, draft.caption);
        window.toastr?.success?.('Sent to chat!', 'CharGram');
    });
    card.querySelector('[data-act="discard"]').addEventListener('click', async () => {
        ig.drafts = ig.drafts.filter((d) => d.id !== draft.id);
        if (state.studioPreview?.id === draft.id) state.studioPreview = null;
        await saveIgData(ig);
        renderIgApp();
    });
    return card;
}

function renderSettingsTab(main, ig, settings) {
    const wrap = document.createElement('div');
    wrap.className = 'crp-ig-studio';
    wrap.innerHTML = `
        <div class="crp-ig-card">
            <div class="crp-ig-card-title"><span>ComfyUI Connection</span></div>
            <label class="crp-label">ComfyUI URL (Colab trycloudflare or local 127.0.0.1:8188)
                <input class="crp-input" id="crp-ig-s-url" placeholder="https://your-tunnel.trycloudflare.com" value="${escHtml(settings.comfyUrl)}" />
            </label>
            <div class="crp-row">
                <button type="button" class="crp-btn crp-btn-sm" id="crp-ig-s-test">Test Connection</button>
                <span id="crp-ig-s-test-out" style="font-size:11px;color:#a8a8a8;"></span>
            </div>
            <div class="crp-row">
                <label class="crp-label" style="flex:1;">Steps (Turbo)
                    <input class="crp-input" id="crp-ig-s-steps" type="number" min="4" max="40" value="${Number(settings.steps) || 8}" />
                </label>
                <label class="crp-label" style="flex:1;">Resolution
                    <input class="crp-input" id="crp-ig-s-res" type="number" min="512" max="1536" step="32" value="${Number(settings.resolution) || 1024}" />
                </label>
            </div>
        </div>

        <div class="crp-ig-card">
            <div class="crp-ig-card-title"><span>Autonomous Instagram (While Chatting)</span></div>
            <label class="crp-row" style="font-size:13px;cursor:pointer;">
                <input type="checkbox" id="crp-ig-s-autopost" ${settings.autoPostEnabled ? 'checked' : ''} />
                Let her create Stories / Posts automatically while chatting
            </label>
            <div class="crp-row">
                <label class="crp-label" style="flex:1;">Frequency
                    <select class="crp-select" id="crp-ig-s-every">
                        <option value="2" ${settings.autoPostEvery == 2 ? 'selected' : ''}>Every 2 replies</option>
                        <option value="4" ${settings.autoPostEvery == 4 ? 'selected' : ''}>Every 4 replies</option>
                        <option value="6" ${settings.autoPostEvery == 6 ? 'selected' : ''}>Every 6 replies</option>
                        <option value="10" ${settings.autoPostEvery == 10 ? 'selected' : ''}>Every 10 replies</option>
                    </select>
                </label>
                <label class="crp-label" style="flex:1;">When generated
                    <select class="crp-select" id="crp-ig-s-behav">
                        <option value="draft" ${settings.autoPostBehavior === 'draft' ? 'selected' : ''}>Save as Draft (I approve)</option>
                        <option value="publish_story" ${settings.autoPostBehavior === 'publish_story' ? 'selected' : ''}>Auto-publish to Story</option>
                        <option value="publish_post" ${settings.autoPostBehavior === 'publish_post' ? 'selected' : ''}>Auto-publish to Posts</option>
                    </select>
                </label>
            </div>
            <label class="crp-row" style="font-size:13px;cursor:pointer;">
                <input type="checkbox" id="crp-ig-s-autostatus" ${settings.autoStatusEnabled ? 'checked' : ''} />
                Auto-update her Status Note bubble from chat mood
            </label>
            <label class="crp-row" style="font-size:13px;cursor:pointer;">
                <input type="checkbox" id="crp-ig-s-autoreply" ${settings.autoReplyComments ? 'checked' : ''} />
                She replies automatically when you comment on a post
            </label>
            <label class="crp-row" style="font-size:13px;cursor:pointer;">
                <input type="checkbox" id="crp-ig-s-usepreset" ${settings.useActivePreset !== false ? 'checked' : ''} />
                Run AI prompts through active Chat Completion preset
            </label>
        </div>

        <div class="crp-ig-card">
            <div class="crp-ig-card-title"><span>Maintenance</span></div>
            <div class="crp-row">
                <button type="button" class="crp-btn crp-btn-sm" id="crp-ig-s-reset-edits">Reset Lasso/Crop Edits</button>
                <button type="button" class="crp-btn crp-btn-danger crp-btn-sm" id="crp-ig-s-clear-drafts">Clear Drafts</button>
                <button type="button" class="crp-btn crp-btn-danger crp-btn-sm" id="crp-ig-s-clear-all">Clear Posts & Stories</button>
            </div>
            <div style="font-size:11px;color:#8e8e8e;">Note: Clearing Posts/Stories never deletes your saved Reference Photo Library.</div>
        </div>
    `;
    main.appendChild(wrap);

    wrap.querySelector('#crp-ig-s-url').addEventListener('change', (e) => { settings.comfyUrl = normalizeBaseUrl(e.target.value); saveSettings(); });
    wrap.querySelector('#crp-ig-s-steps').addEventListener('change', (e) => { settings.steps = Number(e.target.value) || 8; saveSettings(); });
    wrap.querySelector('#crp-ig-s-res').addEventListener('change', (e) => { settings.resolution = Number(e.target.value) || 1024; saveSettings(); });
    wrap.querySelector('#crp-ig-s-autopost').addEventListener('change', (e) => { settings.autoPostEnabled = e.target.checked; saveSettings(); });
    wrap.querySelector('#crp-ig-s-every').addEventListener('change', (e) => { settings.autoPostEvery = Number(e.target.value) || 4; saveSettings(); });
    wrap.querySelector('#crp-ig-s-behav').addEventListener('change', (e) => { settings.autoPostBehavior = e.target.value; saveSettings(); });
    wrap.querySelector('#crp-ig-s-autostatus').addEventListener('change', (e) => { settings.autoStatusEnabled = e.target.checked; saveSettings(); });
    wrap.querySelector('#crp-ig-s-autoreply').addEventListener('change', (e) => { settings.autoReplyComments = e.target.checked; saveSettings(); });
    wrap.querySelector('#crp-ig-s-usepreset').addEventListener('change', (e) => { settings.useActivePreset = e.target.checked; saveSettings(); });

    wrap.querySelector('#crp-ig-s-test').addEventListener('click', async () => {
        const out = wrap.querySelector('#crp-ig-s-test-out');
        out.textContent = 'Testing...'; out.style.color = '#a8a8a8';
        try {
            const info = await testComfyConnection(wrap.querySelector('#crp-ig-s-url').value);
            out.textContent = `Connected: ${info}`; out.style.color = '#7ee2a8';
        } catch (err) {
            out.textContent = `Failed: ${err.message}`; out.style.color = '#ff8e99';
        }
    });
    wrap.querySelector('#crp-ig-s-reset-edits').addEventListener('click', () => {
        state.editedDataUrls = {};
        state.activePollAbort = true;
        state.isGenerating = false;
        window.toastr?.success?.('Cleared cached lasso/crop edits.', 'CharGram');
    });
    wrap.querySelector('#crp-ig-s-clear-drafts').addEventListener('click', async () => {
        ig.drafts = []; state.studioPreview = null; await saveIgData(ig);
        window.toastr?.success?.('Cleared drafts.', 'CharGram');
    });
    wrap.querySelector('#crp-ig-s-clear-all').addEventListener('click', async () => {
        ig.posts = []; ig.stories = []; await saveIgData(ig);
        window.toastr?.success?.('Cleared posts and stories.', 'CharGram');
    });
}

// --- TauriTavern Extensions Drawer & Wand Menu ---
function addExtensionSettingsPanel() {
    if (document.getElementById('crp-settings-container')) return;
    const target = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!target) return;

    const settings = getSettings();
    const wrap = document.createElement('div');
    wrap.id = 'crp-settings-container';
    wrap.className = 'inline-drawer';
    wrap.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>ComfyUI Ref Picker & IG</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="crp-settings-box">
                <button type="button" class="crp-btn crp-btn-primary" id="crp-drawer-quick-chat" style="width:100%;">
                    <i class="fa-solid fa-image"></i> Generate Image (from Chat)
                </button>
                <button type="button" class="crp-btn crp-btn-ig" id="crp-drawer-open-ig" style="width:100%;">
                    <i class="fa-brands fa-instagram"></i> Open Instagram (Feed, Profile & Stories)
                </button>
                <button type="button" class="crp-btn" id="crp-drawer-open-studio" style="width:100%;">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> Open Post & Story Studio
                </button>
                <div class="crp-status" id="crp-drawer-status">Mode: ${settings.genMode === 'edit' ? 'Face+Glasses Lock (Local Match)' : 'Loose Reference'} · ${settings.qualityMode === 'detail' ? 'High Detail' : 'Turbo 8-step'}</div>
                <details style="margin-top:2px;">
                    <summary style="cursor:pointer;font-size:11px;color:#a8a8a8;">Show Last Prompt Used</summary>
                    <div id="crp-drawer-last-prompt" style="font-size:11px;color:#dcdcdc;background:#0d0d0d;padding:8px;border-radius:6px;margin-top:4px;white-space:pre-wrap;word-break:break-word;">${escHtml(state.studioLastPrompt || '(none yet — generate an image first)')}</div>
                </details>
                <label class="crp-row" style="font-size:12px;cursor:pointer;">
                    <input type="checkbox" id="crp-drawer-autopost" ${settings.autoPostEnabled ? 'checked' : ''} />
                    Auto-create IG Story / Post while chatting
                </label>
                <label class="crp-row" style="font-size:12px;cursor:pointer;">
                    <input type="checkbox" id="crp-drawer-autochat" ${settings.autoOnReply ? 'checked' : ''} />
                    Auto-send image to chat after replies
                </label>
            </div>
        </div>
    `;
    target.appendChild(wrap);

    wrap.querySelector('#crp-drawer-quick-chat').addEventListener('click', () => openChatImageModal());
    wrap.querySelector('#crp-drawer-open-ig').addEventListener('click', () => openInstagramApp('feed'));
    wrap.querySelector('#crp-drawer-open-studio').addEventListener('click', () => openInstagramApp('studio'));
    wrap.querySelector('#crp-drawer-autopost').addEventListener('change', (e) => { settings.autoPostEnabled = e.target.checked; saveSettings(); });
    wrap.querySelector('#crp-drawer-autochat').addEventListener('change', (e) => { settings.autoOnReply = e.target.checked; saveSettings(); });
}

function addWandMenuButtons() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    if (!document.getElementById('crp-wand-chat-btn')) {
        const b0 = document.createElement('div');
        b0.id = 'crp-wand-chat-btn';
        b0.className = 'list-group-item flex-container flexGap5';
        b0.innerHTML = `<i class="fa-solid fa-image"></i><span>Generate Image (from Chat)</span>`;
        b0.addEventListener('click', () => { menu.style.display = 'none'; openChatImageModal(); });
        menu.appendChild(b0);
    }
    if (!document.getElementById('crp-wand-ig-btn')) {
        const b1 = document.createElement('div');
        b1.id = 'crp-wand-ig-btn';
        b1.className = 'list-group-item flex-container flexGap5';
        b1.innerHTML = `<i class="fa-brands fa-instagram"></i><span>Open Instagram (CharGram)</span>`;
        b1.addEventListener('click', () => { menu.style.display = 'none'; openInstagramApp('feed'); });
        menu.appendChild(b1);
    }
    if (!document.getElementById('crp-wand-btn')) {
        const b2 = document.createElement('div');
        b2.id = 'crp-wand-btn';
        b2.className = 'list-group-item flex-container flexGap5';
        b2.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles"></i><span>IG Post / Story Studio</span>`;
        b2.addEventListener('click', () => { menu.style.display = 'none'; openInstagramApp('studio'); });
        menu.appendChild(b2);
    }
}

function registerChatHook() {
    const ctx = getCtx();
    if (!ctx?.eventSource || !ctx?.event_types || registerChatHook._bound) return;
    const evt = ctx.event_types.CHARACTER_MESSAGE_RENDERED || ctx.event_types.MESSAGE_RECEIVED;
    if (evt) {
        ctx.eventSource.on(evt, () => setTimeout(handleChatReplyHook, 500));
        registerChatHook._bound = true;
    }
    if (ctx.event_types.CHAT_CHANGED) {
        ctx.eventSource.on(ctx.event_types.CHAT_CHANGED, () => {
            state.igCache = null;
            state.igCharId = null;
            if (document.getElementById('crp-ig-backdrop')) renderIgApp();
        });
    }
}

function init() {
    addExtensionSettingsPanel();
    addWandMenuButtons();
    registerChatHook();
    const obs = new MutationObserver(() => {
        addExtensionSettingsPanel();
        addWandMenuButtons();
        registerChatHook();
    });
    obs.observe(document.body, { childList: true, subtree: true });
    console.log('[CharGram / ComfyUI Ref Picker] Loaded v3.5.0.');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
