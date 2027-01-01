# J.A.R.V.I.S. — Local AI Desktop Assistant

A zero-dependency desktop AI assistant built with Windows PowerShell + a futuristic browser HUD (no Python or Node.js required).

## How to Launch
Double-click **`Start-Jarvis.bat`** in `c:\Users\foxin\Desktop\Jarvis`.
It starts a local server on `http://127.0.0.1:8765/` and opens J.A.R.V.I.S. in Google Chrome / Microsoft Edge app mode.

## Features Included
1. **Multi-Level Knowledge Engine (Nursery → School → IAS/UPSC → Space Scientist)**
   - Works **out of the box** using a built-in math calculator, curated offline knowledge base (`knowledge.json`), live **Wikipedia** summaries, and live **arXiv** paper search for space science / astrophysics.
   - Optional **Gemini API key** support in **⚙ Settings** for full, human-like conversational reasoning across every subject.
2. **Gemini TTS Streaming Voice (`gemini-3.8-flash-tts` · Voice: `Puck`)**
   - Uses the official **Google Gen AI SDK (`google-genai`)** via [jarvis_tts_server.py](file:///c:/Users/foxin/Desktop/Jarvis/jarvis_tts_server.py).
   - Streams raw 24 kHz 16-bit mono PCM chunks directly to the browser's Web Audio API player for low-latency, gapless playback (old `speechSynthesis` / Windows SAPI voice engine removed).
   - Tuned for a smart, responsive AI assistant tone speaking naturally in **English, Hindi, and Hinglish**.
   - Reads `GEMINI_API_KEY` from `.env` (copy `.env.example` → `.env` and paste your key).
   - Click the 🎤 microphone button to speak commands or questions directly, or **⏹ Stop** to interrupt speech immediately.

## CLI Test for Gemini TTS
```powershell
python jarvis_tts_server.py --test "Hello! Main Jarvis hoon, ready to help you." --out test_puck.wav
```
3. **Full Google Ecosystem Launcher**
   - Launch individual apps (Gmail, Drive, Docs, Sheets, Slides, Forms, Calendar, Meet, Chat, Maps, Earth, Photos, Translate, Keep, Contacts, Classroom, Gemini, NotebookLM, News, Scholar, Colab, Play, Search, YouTube).
   - One-click **Core Suite (8 apps)** or **Open All (24 apps)** via buttons or voice (`"open all google apps"`).
4. **YouTube Channel Search**
   - Say or type `"search ISRO on youtube"` or `"search channel NASA on youtube"` to open YouTube filtered directly to channels.
5. **Local Files, Folders & Windows Apps**
   - Open Desktop, Documents, Downloads, Pictures, Music, Videos, drives, or specific apps (Chrome, Explorer, Settings, Calculator, Notepad, Paint, Task Manager, etc.).
   - Say `"find <name>"` or `"open <name>"` to search your user folders and click to open matches.
6. **One-Command Lock PC**
   - Say `"lock my computer"` or click **Lock PC** to immediately lock Windows.
   - *Security note:* Windows prevents applications from bypassing the Lock Screen to unlock automatically. Unlocking requires your PIN, password, or Windows Hello.
7. **Phone Dialer Integration**
   - Enter a phone number in the Quick Dialer box (or type `"call +91 9876543210"` / `"whatsapp 9876543210"`) to launch Windows Phone Link / default `tel:` dialer or WhatsApp.

## Safety & Limitations
- **No USB/pen-drive hacking or offensive features:** This assistant strictly excludes any hacking, malware, exploitation, or unauthorized-access capabilities.
- **Loopback & session security:** The local server listens only on `127.0.0.1`, validates a per-session CSRF token on all POST endpoints, and only runs strictly allowlisted actions.
