# ComfyUI Ref Picker (TauriTavern / SillyTavern Extension)

Pick 1–3 saved reference images directly inside TauriTavern or SillyTavern, optionally **lasso, crop, and resize** them, upload them to ComfyUI (`/upload/image`), run **Qwen-Image-2.1 Turbo 8-step ImageEdit**, and insert the finished image straight into chat.

## Features
- Local saved reference library (`IndexedDB`) — persists across restarts on PC and mobile.
- Built-in **Lasso** (freehand alpha cutout), **Crop Box**, and **Resize** (`Original` / `512` / `768` / `1024` / `1280` px) editor with touch support for phones.
- Dynamic 1, 2, or 3 reference image workflow support (`TextEncodeQwenImage21`).
- Automatically reuses your ComfyUI URL from TauriTavern's built-in Image Generation settings (`extensionSettings.sd.comfy_url`) if already configured.

## Install in TauriTavern / SillyTavern
1. Open **Extensions → Download Extensions & Assets** (Install Extension).
2. Paste:
   ```
   https://github.com/syaheem/comfy-ref-picker
   ```
3. Click **Install / Save** and reload.
4. Open from the **wand menu** (`Generate w/ Ref Picker`) or **Extensions → ComfyUI Ref Picker**.
