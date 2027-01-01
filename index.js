/* ComfyUI Ref Picker — TauriTavern / SillyTavern Third-Party Extension
 * Pick 1–3 saved reference images, lasso/crop/resize them, upload directly to ComfyUI,
 * run Qwen-Image-2.1-Turbo-8step-ImageEdit, and insert the result into chat.
 */

const EXT_KEY = 'comfy_ref_picker';
const DB_NAME = 'comfy_ref_picker_db';
const DB_STORE = 'images';
const MAX_REFS = 3;

const DEFAULT_SETTINGS = {
    comfyUrl: '',
    steps: 8,
    cfg: 1.0,
    resolution: 1024,
    defaultPrompt: 'Place the character from the reference image in the scene described. Natural candid photography, realistic lighting and skin texture. Keep the face, hair, and identity identical to the reference image.',
    sendToChat: true,
    instantOnClick: true,
    autoOnReply: false,
    autoExpandPrompt: true,
    selectedIds: [],
    unetName: 'qwen-image-2.1-step90000-Q4_K_M.gguf',
    clipName: 'Qwen3VL-8B-Instruct-Q4_K_M.gguf',
    vaeName: 'qwen_image_2.1_vae_bf16.safetensors',
    loraName: 'chatrlabs-omni-turbo-8step-fp32.safetensors',
};

let state = {
    library: [], // [{ id, name, dataUrl, createdAt }]
    selectedIds: [], // ordered up to MAX_REFS
    editedDataUrls: {}, // { [id]: dataUrl }
    editingId: null,
    activePollAbort: false,
};

function getCtx() {
    return window.SillyTavern?.getContext?.() || null;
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
    // Auto-reuse the ComfyUI URL from TauriTavern's built-in Image Generation settings if empty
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

// --- IndexedDB storage for the user's reference image library ---
function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(DB_STORE)) {
                db.createObjectStore(DB_STORE, { keyPath: 'id' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function dbLoadAll() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).getAll();
        req.onsuccess = () => {
            const items = (req.result || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            resolve(items);
        };
        req.onerror = () => reject(req.error);
    });
}

async function dbPut(item) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).put(item);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

async function dbDelete(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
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
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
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

// --- ComfyUI REST API Helpers ---
function normalizeBaseUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '');
}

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

function buildWorkflow(uploadedNames, promptText, settings) {
    const seed = Math.floor(Math.random() * 2147483647);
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
            inputs: {
                clip: ['3', 0],
                vae: ['4', 0],
                prompt: promptText,
                negative_prompt: '',
                resolution: Number(settings.resolution) || 1024,
            },
        },
        '10': {
            class_type: 'UnetLoaderGGUF',
            inputs: {
                unet_name: settings.unetName,
            },
        },
        '11': {
            class_type: 'LoraLoaderModelOnly',
            inputs: {
                model: ['10', 0],
                lora_name: settings.loraName,
                strength_model: 1.0,
            },
        },
        '12': {
            class_type: 'QwenImage21Cache',
            inputs: {
                model: ['11', 0],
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
                width: Number(settings.resolution) || 1024,
                height: Number(settings.resolution) || 1024,
            },
        },
        '14': {
            class_type: 'KSampler',
            inputs: {
                model: ['13', 0],
                positive: ['5', 0],
                negative: ['5', 1],
                latent_image: ['5', 2],
                seed,
                steps: Number(settings.steps) || 8,
                cfg: Number(settings.cfg) || 1.0,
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
                filename_prefix: 'tauritavern_refpicker',
            },
        },
    };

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
        throw new Error(`Queue failed (${res.status}): ${txt.slice(0, 240)}`);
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
            const errMsg = JSON.stringify(entry.status.messages || 'Unknown ComfyUI error').slice(0, 300);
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
                const blob = await imgRes.blob();
                return blob;
            }
        }
    }
    throw new Error('Cancelled.');
}

async function insertImageIntoChat(dataUrl) {
    const ctx = getCtx();
    if (!ctx) return false;

    const charName = ctx.name2 || 'Assistant';
    const messageText = '';
    const extra = {
        image: dataUrl,
        title: 'Generated via ComfyUI Ref Picker',
    };

    const msg = {
        name: charName,
        is_user: false,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: messageText,
        extra,
    };

    if (Array.isArray(ctx.chat)) {
        ctx.chat.push(msg);
        if (typeof ctx.addOneMessage === 'function') {
            ctx.addOneMessage(msg);
        }
        if (typeof ctx.saveChat === 'function') {
            await ctx.saveChat();
        }
        return true;
    }
    return false;
}

function getLastChatText() {
    const ctx = getCtx();
    if (!ctx?.chat?.length) return '';
    for (let i = ctx.chat.length - 1; i >= 0; i--) {
        const m = ctx.chat[i];
        if (m && typeof m.mes === 'string' && m.mes.trim()) {
            return m.mes.trim();
        }
    }
    return '';
}

async function generateDetailedPromptFromChat(onStatus = () => {}) {
    const last = getLastChatText();
    const fallback = `A candid photograph of the character from the reference image in the current scene. Natural lighting, realistic skin texture, shallow depth of field. Keep the face, hair, and identity identical to the reference image.`;
    const ctx = getCtx();
    if (!ctx || typeof ctx.generateQuietPrompt !== 'function') {
        onStatus('Chat LLM unavailable — using generic English scene prompt.', 'err');
        return fallback;
    }

    const instruction =
        `Based on the latest chat message below, write ONE fresh, highly detailed photographic image generation prompt strictly in ENGLISH (if the message is in another language, translate and adapt everything into natural English).
Requirements:
- Describe the action and body language in concrete detail: exact pose, movement, posture, hand placement, head tilt, facial expression, gaze direction, and interaction with surroundings/objects.
- Choose clothing that naturally fits the current situation, location, and mood of the scene (do NOT lock or blindly copy the outfit from the reference photo unless the scene matches it).
- Describe camera framing (close-up, waist-up, or medium shot so the face stays clear), lens feel, lighting direction, shadows, background details, and natural skin texture.
- Do NOT copy dialogue verbatim, do NOT use buzzwords like "8k" or "masterpiece", and do NOT add commentary or quotes.
- Output ONLY the English prompt, ending with: "Keep the character's exact face, facial features, hair, and identity identical to the reference image while adapting clothing and pose naturally to the scene."

Latest message:
${last || '(beginning of scene)'}`;

    const attempts = [
        () => ctx.generateQuietPrompt({ quietPrompt: instruction, skipWIAN: true, quietToLoud: false }),
        () => ctx.generateQuietPrompt(instruction, false, true),
        () => ctx.generateQuietPrompt(instruction),
    ];

    let lastErr = null;
    for (const run of attempts) {
        try {
            const expanded = await run();
            const clean = String(expanded || '')
                .replace(/^["'`]+|["'`]+$/g, '')
                .trim();
            if (clean.length > 20) {
                return clean;
            }
        } catch (e) {
            lastErr = e;
        }
    }

    console.warn('[ComfyUI Ref Picker] generateQuietPrompt failed:', lastErr);
    onStatus(`LLM prompt error: ${lastErr?.message || 'empty response'} — using fallback English prompt.`, 'err');
    return fallback;
}

let isAutoGenerating = false;

async function runGenerationPipeline(promptText, onStatus = () => {}) {
    const settings = getSettings();
    const baseUrl = normalizeBaseUrl(settings.comfyUrl);
    if (!baseUrl) throw new Error('ComfyUI URL is not set.');

    if (!state.library.length) {
        state.library = await dbLoadAll();
    }
    const selIds = (state.selectedIds.length ? state.selectedIds : (settings.selectedIds || []))
        .filter((id) => state.library.some((x) => x.id === id))
        .slice(0, MAX_REFS);
    if (!selIds.length) throw new Error('No reference image selected.');

    const uploadedNames = [];
    for (let i = 0; i < selIds.length; i++) {
        const id = selIds[i];
        const item = state.library.find((x) => x.id === id);
        if (!item) continue;
        onStatus(`Uploading reference ${i + 1}/${selIds.length} (${item.name || 'image'})...`);
        const dataUrl = state.editedDataUrls[id] || item.dataUrl;
        const blob = dataUrlToBlob(dataUrl);
        const nonce = Math.random().toString(36).slice(2, 7);
        const remoteName = `tt_ref_${i + 1}_${Date.now()}_${nonce}.png`;
        const savedName = await uploadImageToComfy(baseUrl, blob, remoteName);
        uploadedNames.push(savedName);
    }

    onStatus(`Running ComfyUI with [${uploadedNames.join(', ')}]...`);
    const workflow = buildWorkflow(uploadedNames, promptText, settings);
    const outBlob = await queueAndWait(baseUrl, workflow, onStatus);
    const outDataUrl = await blobToDataUrl(outBlob);
    if (settings.sendToChat) {
        await insertImageIntoChat(outDataUrl);
    }
    return { outDataUrl, uploadedNames, promptText };
}

async function handleAutoReply() {
    const settings = getSettings();
    if (!settings.autoOnReply || isAutoGenerating) return;
    if (!normalizeBaseUrl(settings.comfyUrl)) return;
    const savedSel = settings.selectedIds || [];
    if (!state.selectedIds.length && !savedSel.length) return;

    isAutoGenerating = true;
    try {
        window.toastr?.info?.('ComfyUI Ref Picker: creating prompt & generating image...', 'Auto Image');
        const prompt = settings.autoExpandPrompt
            ? await generateDetailedPromptFromChat()
            : `${getLastChatText()}\n\nKeep the character's face, hair, and identity identical to the reference image(s).`;
        await runGenerationPipeline(prompt, () => {});
        window.toastr?.success?.('Auto image added to chat!', 'ComfyUI Ref Picker');
    } catch (err) {
        window.toastr?.error?.(String(err?.message || err), 'ComfyUI Ref Picker');
    } finally {
        isAutoGenerating = false;
    }
}

// --- Interactive Crop / Lasso / Resize Editor ---
function mountEditor(container, sourceDataUrl, onApply, onCancel) {
    let mode = 'lasso'; // 'lasso' | 'crop'
    let resizeMax = 1024;
    let workingImg = null;
    let points = [];
    let cropStart = null;
    let cropEnd = null;
    let isDrawing = false;

    container.innerHTML = `
        <div class="crp-editor-wrap">
            <div class="crp-row" style="width:100%; justify-content:space-between;">
                <div class="crp-row">
                    <button type="button" class="crp-btn crp-btn-active" data-mode="lasso">Lasso</button>
                    <button type="button" class="crp-btn" data-mode="crop">Crop Box</button>
                    <button type="button" class="crp-btn" id="crp-ed-clear">Clear Selection</button>
                </div>
                <div class="crp-row">
                    <span class="crp-label" style="margin:0;">Resize max:</span>
                    <select class="crp-select" id="crp-ed-resize">
                        <option value="0">Original</option>
                        <option value="512">512 px</option>
                        <option value="768">768 px</option>
                        <option value="1024" selected>1024 px</option>
                        <option value="1280">1280 px</option>
                    </select>
                </div>
            </div>
            <div class="crp-canvas-box">
                <canvas id="crp-editor-canvas"></canvas>
            </div>
            <div class="crp-row" style="width:100%; justify-content:space-between;">
                <span style="font-size:11px; color:#9aa3b2;">Drag on the image to draw a lasso or crop box (leave empty to only resize).</span>
                <div class="crp-row">
                    <button type="button" class="crp-btn" id="crp-ed-cancel">Cancel</button>
                    <button type="button" class="crp-btn crp-btn-primary" id="crp-ed-apply">Apply Edit</button>
                </div>
            </div>
        </div>
    `;

    const canvas = container.querySelector('#crp-editor-canvas');
    const ctx2d = canvas.getContext('2d');
    const modeBtns = container.querySelectorAll('[data-mode]');
    const resizeSel = container.querySelector('#crp-ed-resize');

    function redraw() {
        if (!workingImg) return;
        ctx2d.clearRect(0, 0, canvas.width, canvas.height);
        ctx2d.drawImage(workingImg, 0, 0, canvas.width, canvas.height);

        if (mode === 'lasso' && points.length > 1) {
            ctx2d.save();
            ctx2d.strokeStyle = '#5b8cff';
            ctx2d.fillStyle = 'rgba(91, 140, 255, 0.20)';
            ctx2d.lineWidth = Math.max(2, canvas.width / 250);
            ctx2d.beginPath();
            ctx2d.moveTo(points[0].x, points[0].y);
            for (let i = 1; i < points.length; i++) ctx2d.lineTo(points[i].x, points[i].y);
            if (!isDrawing && points.length > 2) {
                ctx2d.closePath();
                ctx2d.fill();
            }
            ctx2d.stroke();
            ctx2d.restore();
        } else if (mode === 'crop' && cropStart && cropEnd) {
            const x = Math.min(cropStart.x, cropEnd.x);
            const y = Math.min(cropStart.y, cropEnd.y);
            const w = Math.abs(cropEnd.x - cropStart.x);
            const h = Math.abs(cropEnd.y - cropStart.y);
            ctx2d.save();
            ctx2d.fillStyle = 'rgba(0,0,0,0.45)';
            ctx2d.fillRect(0, 0, canvas.width, canvas.height);
            ctx2d.clearRect(x, y, w, h);
            ctx2d.drawImage(workingImg, x, y, w, h, x, y, w, h);
            ctx2d.strokeStyle = '#5b8cff';
            ctx2d.lineWidth = Math.max(2, canvas.width / 250);
            ctx2d.strokeRect(x, y, w, h);
            ctx2d.restore();
        }
    }

    function getPt(e) {
        const rect = canvas.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        const scaleX = canvas.width / rect.width;
        const scaleY = canvas.height / rect.height;
        return {
            x: Math.max(0, Math.min(canvas.width, (clientX - rect.left) * scaleX)),
            y: Math.max(0, Math.min(canvas.height, (clientY - rect.top) * scaleY)),
        };
    }

    const startDraw = (e) => {
        e.preventDefault();
        isDrawing = true;
        const pt = getPt(e);
        if (mode === 'lasso') {
            points = [pt];
        } else {
            cropStart = pt;
            cropEnd = pt;
        }
        redraw();
    };
    const moveDraw = (e) => {
        if (!isDrawing) return;
        e.preventDefault();
        const pt = getPt(e);
        if (mode === 'lasso') {
            points.push(pt);
        } else {
            cropEnd = pt;
        }
        redraw();
    };
    const endDraw = () => {
        if (!isDrawing) return;
        isDrawing = false;
        redraw();
    };

    canvas.addEventListener('mousedown', startDraw);
    window.addEventListener('mousemove', moveDraw);
    window.addEventListener('mouseup', endDraw);
    canvas.addEventListener('touchstart', startDraw, { passive: false });
    window.addEventListener('touchmove', moveDraw, { passive: false });
    window.addEventListener('touchend', endDraw);

    const cleanup = () => {
        window.removeEventListener('mousemove', moveDraw);
        window.removeEventListener('mouseup', endDraw);
        window.removeEventListener('touchmove', moveDraw);
        window.removeEventListener('touchend', endDraw);
    };

    modeBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            mode = btn.dataset.mode;
            modeBtns.forEach((b) => b.classList.toggle('crp-btn-active', b === btn));
            points = [];
            cropStart = null;
            cropEnd = null;
            redraw();
        });
    });

    resizeSel.addEventListener('change', () => {
        resizeMax = Number(resizeSel.value) || 0;
    });

    container.querySelector('#crp-ed-clear').addEventListener('click', () => {
        points = [];
        cropStart = null;
        cropEnd = null;
        redraw();
    });

    container.querySelector('#crp-ed-cancel').addEventListener('click', () => {
        cleanup();
        onCancel();
    });

    container.querySelector('#crp-ed-apply').addEventListener('click', () => {
        if (!workingImg) return;
        let outCanvas = document.createElement('canvas');
        let octx = outCanvas.getContext('2d');

        if (mode === 'lasso' && points.length > 2) {
            let minX = canvas.width, minY = canvas.height, maxX = 0, maxY = 0;
            for (const p of points) {
                minX = Math.min(minX, p.x);
                minY = Math.min(minY, p.y);
                maxX = Math.max(maxX, p.x);
                maxY = Math.max(maxY, p.y);
            }
            const cw = Math.max(16, Math.round(maxX - minX));
            const ch = Math.max(16, Math.round(maxY - minY));
            outCanvas.width = cw;
            outCanvas.height = ch;
            octx.beginPath();
            octx.moveTo(points[0].x - minX, points[0].y - minY);
            for (let i = 1; i < points.length; i++) {
                octx.lineTo(points[i].x - minX, points[i].y - minY);
            }
            octx.closePath();
            octx.clip();
            octx.drawImage(workingImg, -minX, -minY, canvas.width, canvas.height);
        } else if (mode === 'crop' && cropStart && cropEnd) {
            const x = Math.round(Math.min(cropStart.x, cropEnd.x));
            const y = Math.round(Math.min(cropStart.y, cropEnd.y));
            const w = Math.max(16, Math.round(Math.abs(cropEnd.x - cropStart.x)));
            const h = Math.max(16, Math.round(Math.abs(cropEnd.y - cropStart.y)));
            outCanvas.width = w;
            outCanvas.height = h;
            octx.drawImage(workingImg, x, y, w, h, 0, 0, w, h);
        } else {
            outCanvas.width = canvas.width;
            outCanvas.height = canvas.height;
            octx.drawImage(workingImg, 0, 0, canvas.width, canvas.height);
        }

        // Resize if requested
        if (resizeMax > 0) {
            const maxSide = Math.max(outCanvas.width, outCanvas.height);
            if (maxSide !== resizeMax) {
                const scale = resizeMax / maxSide;
                const rc = document.createElement('canvas');
                rc.width = Math.max(32, Math.round((outCanvas.width * scale) / 8) * 8);
                rc.height = Math.max(32, Math.round((outCanvas.height * scale) / 8) * 8);
                rc.getContext('2d').drawImage(outCanvas, 0, 0, rc.width, rc.height);
                outCanvas = rc;
            }
        }

        cleanup();
        onApply(outCanvas.toDataURL('image/png'));
    });

    loadImageEl(sourceDataUrl).then((img) => {
        workingImg = img;
        const previewCap = 1400;
        const scale = Math.min(1, previewCap / Math.max(img.width, img.height));
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        redraw();
    });
}

// --- Main Picker Modal ---
async function openPickerModal() {
    document.getElementById('crp-modal-backdrop')?.remove();
    const settings = getSettings();
    state.library = await dbLoadAll();

    const backdrop = document.createElement('div');
    backdrop.id = 'crp-modal-backdrop';
    backdrop.innerHTML = `
        <div id="crp-modal">
            <div class="crp-header">
                <h3>ComfyUI Ref Picker</h3>
                <button class="crp-close" id="crp-close-btn" title="Close">&times;</button>
            </div>
            <div class="crp-body">
                <div>
                    <div class="crp-row" style="justify-content:space-between; margin-bottom:6px;">
                        <span class="crp-label" style="margin:0;">1. Select up to ${MAX_REFS} reference images (click to toggle, click <b>Edit</b> to lasso / crop / resize)</span>
                        <div class="crp-row">
                            <input type="file" id="crp-file-input" accept="image/*" multiple style="display:none;" />
                            <button type="button" class="crp-btn" id="crp-add-btn">+ Add Images</button>
                            <button type="button" class="crp-btn" id="crp-clear-sel-btn">Clear Selection</button>
                        </div>
                    </div>
                    <div class="crp-gallery" id="crp-gallery"></div>
                </div>

                <div id="crp-editor-slot"></div>

                <div>
                    <div class="crp-row" style="justify-content:space-between; margin-bottom:4px;">
                        <span class="crp-label" style="margin:0;">2. Edit / Scene Prompt</span>
                        <div class="crp-row">
                            <button type="button" class="crp-btn" id="crp-ai-prompt-btn">AI Prompt from Chat</button>
                            <button type="button" class="crp-btn" id="crp-use-last-btn">Use Last Message</button>
                        </div>
                    </div>
                    <textarea class="crp-textarea" id="crp-prompt-input" placeholder="Describe the scene, lighting, pose, outfit..."></textarea>
                </div>

                <div class="crp-row">
                    <div style="flex:2; min-width:220px;">
                        <span class="crp-label">ComfyUI URL</span>
                        <input class="crp-input" id="crp-url-input" placeholder="https://your-tunnel.trycloudflare.com" style="width:100%;" value="${settings.comfyUrl}" />
                    </div>
                    <div style="width:88px;">
                        <span class="crp-label">Steps</span>
                        <input class="crp-input" id="crp-steps-input" type="number" min="4" max="40" style="width:100%;" value="${settings.steps}" />
                    </div>
                    <div style="width:110px;">
                        <span class="crp-label">Resolution</span>
                        <select class="crp-select" id="crp-res-input" style="width:100%;">
                            <option value="768" ${settings.resolution == 768 ? 'selected' : ''}>768 px</option>
                            <option value="1024" ${settings.resolution == 1024 ? 'selected' : ''}>1024 px</option>
                            <option value="1280" ${settings.resolution == 1280 ? 'selected' : ''}>1280 px</option>
                        </select>
                    </div>
                    <label class="crp-row" style="font-size:12px; color:#c8d0df; margin-top:16px; cursor:pointer;">
                        <input type="checkbox" id="crp-instant-click" ${settings.instantOnClick ? 'checked' : ''} />
                        1-tap generate on photo click
                    </label>
                    <label class="crp-row" style="font-size:12px; color:#c8d0df; margin-top:16px; cursor:pointer;">
                        <input type="checkbox" id="crp-send-chat" ${settings.sendToChat ? 'checked' : ''} />
                        Insert in chat
                    </label>
                </div>

                <div class="crp-status" id="crp-status">Ready. Pick 1–${MAX_REFS} reference image(s) and click Generate.</div>
                <div class="crp-preview" id="crp-preview"></div>
            </div>
            <div class="crp-footer">
                <span style="font-size:11px; color:#8b95a7;" id="crp-sel-summary">0 selected</span>
                <div class="crp-row">
                    <button type="button" class="crp-btn crp-btn-danger" id="crp-cancel-gen-btn" style="display:none;">Cancel</button>
                    <button type="button" class="crp-btn crp-btn-primary" id="crp-generate-btn">Generate Image</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(backdrop);

    const gallery = backdrop.querySelector('#crp-gallery');
    const editorSlot = backdrop.querySelector('#crp-editor-slot');
    const fileInput = backdrop.querySelector('#crp-file-input');
    const promptInput = backdrop.querySelector('#crp-prompt-input');
    const urlInput = backdrop.querySelector('#crp-url-input');
    const stepsInput = backdrop.querySelector('#crp-steps-input');
    const resInput = backdrop.querySelector('#crp-res-input');
    const sendChatChk = backdrop.querySelector('#crp-send-chat');
    const instantClickChk = backdrop.querySelector('#crp-instant-click');
    const statusEl = backdrop.querySelector('#crp-status');
    const previewEl = backdrop.querySelector('#crp-preview');
    const selSummary = backdrop.querySelector('#crp-sel-summary');
    const genBtn = backdrop.querySelector('#crp-generate-btn');
    const cancelGenBtn = backdrop.querySelector('#crp-cancel-gen-btn');

    promptInput.value = settings.defaultPrompt;

    function setStatus(msg, cls = '') {
        statusEl.textContent = msg;
        statusEl.className = `crp-status ${cls}`.trim();
    }

    // Persist last selection inside settings so auto-generation knows which refs to use
    if (!state.selectedIds.length && Array.isArray(settings.selectedIds) && settings.selectedIds.length) {
        state.selectedIds = settings.selectedIds.filter((id) => state.library.some((x) => x.id === id)).slice(0, MAX_REFS);
    }

    function renderGallery() {
        gallery.innerHTML = '';
        selSummary.textContent = `${state.selectedIds.length} / ${MAX_REFS} selected`;
        settings.selectedIds = [...state.selectedIds];
        saveSettings();
        if (!state.library.length) {
            gallery.innerHTML = `<div class="crp-empty">No saved reference images yet. Click <b>+ Add Images</b> above to add photos from your PC or phone.</div>`;
            return;
        }
        state.library.forEach((item) => {
            const selIdx = state.selectedIds.indexOf(item.id);
            const card = document.createElement('div');
            card.className = `crp-thumb ${selIdx >= 0 ? 'selected' : ''}`;
            const thumbSrc = state.editedDataUrls[item.id] || item.dataUrl;
            card.innerHTML = `
                <img src="${thumbSrc}" alt="${item.name || 'ref'}" />
                ${selIdx >= 0 ? `<span class="crp-thumb-badge">${selIdx + 1}</span>` : ''}
                <div class="crp-thumb-actions">
                    <button type="button" class="crp-thumb-mini edit" title="Lasso / Crop / Resize">Edit</button>
                    <button type="button" class="crp-thumb-mini del" title="Delete">&times;</button>
                </div>
            `;
            card.addEventListener('click', async (e) => {
                if (e.target.closest('.crp-thumb-mini')) return;
                if (instantClickChk.checked) {
                    // 1-tap mode: select just this photo, generate fresh English prompt via LLM, and run immediately
                    state.selectedIds = [item.id];
                    renderGallery();
                    settings.instantOnClick = true;
                    settings.comfyUrl = normalizeBaseUrl(urlInput.value);
                    settings.steps = Number(stepsInput.value) || 8;
                    settings.resolution = Number(resInput.value) || 1024;
                    settings.sendToChat = sendChatChk.checked;
                    saveSettings();
                    if (!settings.comfyUrl) {
                        setStatus('Enter your ComfyUI URL first.', 'err');
                        return;
                    }
                    genBtn.disabled = true;
                    cancelGenBtn.style.display = 'inline-flex';
                    previewEl.innerHTML = '';
                    try {
                        setStatus('Asking chat LLM to write a fresh English prompt...');
                        const aiPrompt = await generateDetailedPromptFromChat(setStatus);
                        promptInput.value = aiPrompt;
                        const { outDataUrl, uploadedNames } = await runGenerationPipeline(aiPrompt, (s) => setStatus(s));
                        previewEl.innerHTML = `
                            <img src="${outDataUrl}" alt="Generated result" />
                            <div class="crp-row" style="justify-content:center; margin-top:8px;">
                                <a class="crp-btn" href="${outDataUrl}" download="comfy_ref_${Date.now()}.png">Download Image</a>
                            </div>
                        `;
                        setStatus(`Done! Used ref: ${uploadedNames.join(', ')}`, 'ok');
                    } catch (err) {
                        setStatus(String(err?.message || err), 'err');
                    } finally {
                        genBtn.disabled = false;
                        cancelGenBtn.style.display = 'none';
                    }
                    return;
                }
                const idx = state.selectedIds.indexOf(item.id);
                if (idx >= 0) {
                    state.selectedIds.splice(idx, 1);
                } else if (state.selectedIds.length < MAX_REFS) {
                    state.selectedIds.push(item.id);
                } else {
                    setStatus(`Maximum ${MAX_REFS} reference images selected. Click one to deselect first.`, 'err');
                }
                renderGallery();
            });
            card.querySelector('.edit').addEventListener('click', (e) => {
                e.stopPropagation();
                state.editingId = item.id;
                const src = state.editedDataUrls[item.id] || item.dataUrl;
                mountEditor(
                    editorSlot,
                    src,
                    (newDataUrl) => {
                        state.editedDataUrls[item.id] = newDataUrl;
                        if (!state.selectedIds.includes(item.id) && state.selectedIds.length < MAX_REFS) {
                            state.selectedIds.push(item.id);
                        }
                        editorSlot.innerHTML = '';
                        state.editingId = null;
                        setStatus('Saved lasso/crop/resize edit for this session!', 'ok');
                        renderGallery();
                    },
                    () => {
                        editorSlot.innerHTML = '';
                        state.editingId = null;
                    }
                );
            });
            card.querySelector('.del').addEventListener('click', async (e) => {
                e.stopPropagation();
                await dbDelete(item.id);
                state.library = state.library.filter((x) => x.id !== item.id);
                state.selectedIds = state.selectedIds.filter((id) => id !== item.id);
                delete state.editedDataUrls[item.id];
                renderGallery();
            });
            gallery.appendChild(card);
        });
    }

    renderGallery();

    backdrop.querySelector('#crp-close-btn').addEventListener('click', () => {
        state.activePollAbort = true;
        backdrop.remove();
    });
    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
            state.activePollAbort = true;
            backdrop.remove();
        }
    });

    backdrop.querySelector('#crp-add-btn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
        const files = Array.from(fileInput.files || []);
        for (const f of files) {
            const dataUrl = await fileToDataUrl(f);
            const rec = {
                id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                name: f.name,
                dataUrl,
                createdAt: Date.now(),
            };
            await dbPut(rec);
            state.library.unshift(rec);
            if (state.selectedIds.length < MAX_REFS) state.selectedIds.push(rec.id);
        }
        fileInput.value = '';
        renderGallery();
        setStatus(`Added ${files.length} image(s) to your library.`, 'ok');
    });

    backdrop.querySelector('#crp-clear-sel-btn').addEventListener('click', () => {
        state.selectedIds = [];
        renderGallery();
    });

    backdrop.querySelector('#crp-use-last-btn').addEventListener('click', () => {
        const last = getLastChatText();
        if (!last) {
            setStatus('No chat message found yet.', 'err');
            return;
        }
        promptInput.value = `${last}\n\nKeep the character's face, hair, and identity identical to the reference image.`;
        setStatus('Loaded last chat message into the prompt box.');
    });

    instantClickChk.addEventListener('change', () => {
        settings.instantOnClick = instantClickChk.checked;
        saveSettings();
    });

    backdrop.querySelector('#crp-ai-prompt-btn').addEventListener('click', async () => {
        setStatus('Asking your chat LLM to write a fresh English prompt...');
        const p = await generateDetailedPromptFromChat(setStatus);
        promptInput.value = p;
        setStatus('Detailed English prompt ready! Click Generate Image.', 'ok');
    });

    cancelGenBtn.addEventListener('click', () => {
        state.activePollAbort = true;
        setStatus('Cancelling...', '');
    });

    genBtn.addEventListener('click', async () => {
        if (!state.selectedIds.length) {
            setStatus('Please select at least 1 reference image first.', 'err');
            return;
        }
        const baseUrl = normalizeBaseUrl(urlInput.value);
        if (!baseUrl) {
            setStatus('Enter your ComfyUI URL first.', 'err');
            return;
        }
        const promptText = promptInput.value.trim();
        if (!promptText) {
            setStatus('Enter a prompt first.', 'err');
            return;
        }

        // Save user's latest settings
        settings.comfyUrl = baseUrl;
        settings.steps = Number(stepsInput.value) || 8;
        settings.resolution = Number(resInput.value) || 1024;
        settings.defaultPrompt = promptText;
        settings.sendToChat = sendChatChk.checked;
        saveSettings();

        genBtn.disabled = true;
        cancelGenBtn.style.display = 'inline-flex';
        previewEl.innerHTML = '';

        try {
            const uploadedNames = [];
            for (let i = 0; i < state.selectedIds.length; i++) {
                const id = state.selectedIds[i];
                const item = state.library.find((x) => x.id === id);
                if (!item) continue;
                setStatus(`Uploading reference ${i + 1}/${state.selectedIds.length} to ComfyUI...`);
                const dataUrl = state.editedDataUrls[id] || item.dataUrl;
                const blob = dataUrlToBlob(dataUrl);
                const remoteName = `tt_ref_${i + 1}_${Date.now()}.png`;
                const savedName = await uploadImageToComfy(baseUrl, blob, remoteName);
                uploadedNames.push(savedName);
            }

            setStatus('Sending workflow to ComfyUI...');
            const workflow = buildWorkflow(uploadedNames, promptText, settings);
            const outBlob = await queueAndWait(baseUrl, workflow, (s) => setStatus(s));
            const outDataUrl = await blobToDataUrl(outBlob);

            previewEl.innerHTML = `
                <img src="${outDataUrl}" alt="Generated result" />
                <div class="crp-row" style="justify-content:center; margin-top:8px;">
                    <a class="crp-btn" href="${outDataUrl}" download="comfy_ref_${Date.now()}.png">Download Image</a>
                </div>
            `;

            if (sendChatChk.checked) {
                const ok = await insertImageIntoChat(outDataUrl);
                setStatus(ok ? 'Done! Image inserted into chat.' : 'Done! (Open a chat to insert automatically.)', 'ok');
            } else {
                setStatus('Done! Image ready above.', 'ok');
            }
        } catch (err) {
            setStatus(String(err?.message || err), 'err');
        } finally {
            genBtn.disabled = false;
            cancelGenBtn.style.display = 'none';
        }
    });
}

// --- Settings drawer & Wand button registration ---
async function triggerInstantFromId(itemId, statusCb = () => {}) {
    const settings = getSettings();
    const baseUrl = normalizeBaseUrl(settings.comfyUrl);
    if (!baseUrl) {
        const msg = 'Set your ComfyUI URL inside Settings first.';
        statusCb(msg, 'err');
        window.toastr?.error?.(msg, 'ComfyUI Ref Picker');
        return;
    }
    state.selectedIds = [itemId];
    settings.selectedIds = [itemId];
    saveSettings();

    if (isAutoGenerating) return;
    isAutoGenerating = true;
    try {
        statusCb('Creating detailed English prompt...', '');
        window.toastr?.info?.('Creating prompt & generating image...', 'ComfyUI Ref Picker');
        const aiPrompt = await generateDetailedPromptFromChat(statusCb);
        const { outDataUrl, uploadedNames } = await runGenerationPipeline(aiPrompt, (s) => statusCb(s, ''));
        statusCb(`Done! Used ref: ${uploadedNames.join(', ')}`, 'ok');
        window.toastr?.success?.(`Image added to chat! (ref: ${uploadedNames[0] || 'ok'})`, 'ComfyUI Ref Picker');
        return outDataUrl;
    } catch (err) {
        const em = String(err?.message || err);
        statusCb(em, 'err');
        window.toastr?.error?.(em, 'ComfyUI Ref Picker');
    } finally {
        isAutoGenerating = false;
    }
}

async function renderDrawerGallery(wrap) {
    const grid = wrap.querySelector('#crp-drawer-gallery');
    const status = wrap.querySelector('#crp-drawer-status');
    if (!grid) return;

    state.library = await dbLoadAll();
    const settings = getSettings();
    const setStatus = (msg, cls = '') => {
        if (!status) return;
        status.textContent = msg;
        status.className = `crp-status ${cls}`.trim();
    };

    grid.innerHTML = '';
    if (!state.library.length) {
        grid.innerHTML = `<div class="crp-empty">Tap <b>Settings → + Add Images</b> below to add your photos.</div>`;
        return;
    }

    state.library.forEach((item) => {
        const isSel = (settings.selectedIds || []).includes(item.id);
        const card = document.createElement('div');
        card.className = `crp-thumb ${isSel ? 'selected' : ''}`;
        const src = state.editedDataUrls[item.id] || item.dataUrl;
        card.innerHTML = `<img src="${src}" alt="${item.name || 'ref'}" />`;
        card.addEventListener('click', async () => {
            await triggerInstantFromId(item.id, setStatus);
            renderDrawerGallery(wrap);
        });
        grid.appendChild(card);
    });
}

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
            <b>ComfyUI Ref Picker</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="crp-settings-box">
                <div class="crp-gallery" id="crp-drawer-gallery"></div>
                <div class="crp-status" id="crp-drawer-status">Tap any image to generate immediately.</div>
                <details style="margin-top:4px;">
                    <summary style="cursor:pointer; font-size:12px; color:#a9b2c3;">Settings & Manage Images</summary>
                    <div class="crp-settings-box" style="margin-top:6px;">
                        <div class="crp-row">
                            <input type="file" id="crp-drawer-file" accept="image/*" multiple style="display:none;" />
                            <button type="button" class="menu_button" id="crp-drawer-add-btn">+ Add Images</button>
                            <button type="button" class="menu_button" id="crp-open-picker-btn">Lasso / Crop / Edit</button>
                            <button type="button" class="menu_button" id="crp-reset-refs-btn">Reset Ref / Edits</button>
                        </div>
                        <label class="crp-label">ComfyUI URL
                            <input class="text_pole" id="crp-set-url" placeholder="https://your-tunnel.trycloudflare.com" value="${settings.comfyUrl}" />
                        </label>
                        <div class="crp-row">
                            <label class="crp-label">Steps
                                <input class="text_pole" id="crp-set-steps" type="number" min="4" max="40" value="${settings.steps}" style="width:80px;" />
                            </label>
                            <label class="crp-label">Resolution
                                <input class="text_pole" id="crp-set-res" type="number" min="512" max="1536" step="64" value="${settings.resolution}" style="width:95px;" />
                            </label>
                        </div>
                        <label class="crp-row" style="font-size:12px; cursor:pointer;">
                            <input type="checkbox" id="crp-set-auto" ${settings.autoOnReply ? 'checked' : ''} />
                            Auto-generate after every AI reply
                        </label>
                        <label class="crp-row" style="font-size:12px; cursor:pointer;">
                            <input type="checkbox" id="crp-set-auto-expand" ${settings.autoExpandPrompt ? 'checked' : ''} />
                            Write detailed English prompt via chat LLM
                        </label>
                    </div>
                </details>
            </div>
        </div>
    `;
    target.appendChild(wrap);

    const drawerFile = wrap.querySelector('#crp-drawer-file');
    wrap.querySelector('#crp-drawer-add-btn').addEventListener('click', () => drawerFile.click());
    drawerFile.addEventListener('change', async () => {
        const files = Array.from(drawerFile.files || []);
        for (const f of files) {
            const dataUrl = await fileToDataUrl(f);
            const rec = {
                id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                name: f.name,
                dataUrl,
                createdAt: Date.now(),
            };
            await dbPut(rec);
        }
        drawerFile.value = '';
        await renderDrawerGallery(wrap);
    });

    wrap.querySelector('#crp-open-picker-btn').addEventListener('click', openPickerModal);
    wrap.querySelector('#crp-reset-refs-btn').addEventListener('click', () => {
        state.selectedIds = [];
        state.editedDataUrls = {};
        state.activePollAbort = true;
        isAutoGenerating = false;
        settings.selectedIds = [];
        saveSettings();
        const st = wrap.querySelector('#crp-drawer-status');
        if (st) {
            st.textContent = 'Reset complete — cleared selected reference, cached lasso/crops, and any stuck job.';
            st.className = 'crp-status ok';
        }
        renderDrawerGallery(wrap);
    });
    wrap.querySelector('#crp-set-url').addEventListener('change', (e) => {
        settings.comfyUrl = normalizeBaseUrl(e.target.value);
        saveSettings();
    });
    wrap.querySelector('#crp-set-steps').addEventListener('change', (e) => {
        settings.steps = Number(e.target.value) || 8;
        saveSettings();
    });
    wrap.querySelector('#crp-set-res').addEventListener('change', (e) => {
        settings.resolution = Number(e.target.value) || 1024;
        saveSettings();
    });
    wrap.querySelector('#crp-set-auto').addEventListener('change', (e) => {
        settings.autoOnReply = e.target.checked;
        saveSettings();
    });
    wrap.querySelector('#crp-set-auto-expand').addEventListener('change', (e) => {
        settings.autoExpandPrompt = e.target.checked;
        saveSettings();
    });

    renderDrawerGallery(wrap);
}

function addWandMenuButton() {
    if (document.getElementById('crp-wand-btn')) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;

    const btn = document.createElement('div');
    btn.id = 'crp-wand-btn';
    btn.className = 'list-group-item flex-container flexGap5';
    btn.innerHTML = `<i class="fa-solid fa-crop-simple"></i><span>Generate w/ Ref Picker</span>`;
    btn.addEventListener('click', () => {
        menu.style.display = 'none';
        openPickerModal();
    });
    menu.appendChild(btn);
}

function registerChatHook() {
    const ctx = getCtx();
    if (!ctx?.eventSource || !ctx?.event_types) return;
    if (registerChatHook._bound) return;
    const evt = ctx.event_types.CHARACTER_MESSAGE_RENDERED || ctx.event_types.MESSAGE_RECEIVED;
    if (evt) {
        ctx.eventSource.on(evt, () => {
            setTimeout(handleAutoReply, 400);
        });
        registerChatHook._bound = true;
    }
}

function init() {
    addExtensionSettingsPanel();
    addWandMenuButton();
    registerChatHook();
    const obs = new MutationObserver(() => {
        addExtensionSettingsPanel();
        addWandMenuButton();
        registerChatHook();
    });
    obs.observe(document.body, { childList: true, subtree: true });
    console.log('[ComfyUI Ref Picker] Loaded v1.3.1.');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
