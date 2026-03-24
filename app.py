import os
import re
import tempfile
import threading
import uuid

import yt_dlp
from flask import Flask, Response, jsonify, render_template, request, send_file

app = Flask(__name__)

# In-memory store for download progress keyed by download_id
_progress: dict = {}
_progress_lock = threading.Lock()

YOUTUBE_URL_RE = re.compile(
    r"^(https?://)?(www\.)?"
    r"(youtube\.com/(watch\?v=|shorts/|embed/)|youtu\.be/)"
    r"[\w\-]{11}$"
)


def _is_valid_youtube_url(url: str) -> bool:
    return bool(YOUTUBE_URL_RE.match(url.strip()))


def _make_progress_hook(download_id: str):
    def hook(d: dict):
        with _progress_lock:
            if d["status"] == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate", 0)
                downloaded = d.get("downloaded_bytes", 0)
                percent = int(downloaded / total * 100) if total else 0
                _progress[download_id] = {
                    "status": "downloading",
                    "percent": percent,
                    "speed": d.get("_speed_str", ""),
                    "eta": d.get("_eta_str", ""),
                }
            elif d["status"] == "finished":
                _progress[download_id] = {"status": "finished", "percent": 100}
            elif d["status"] == "error":
                _progress[download_id] = {"status": "error", "percent": 0}

    return hook


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/info", methods=["POST"])
def video_info():
    """Return title, thumbnail, and available formats for a YouTube URL."""
    url = (request.json or {}).get("url", "").strip()
    if not url or not _is_valid_youtube_url(url):
        return jsonify({"error": "Please enter a valid YouTube URL."}), 400

    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except yt_dlp.utils.DownloadError as exc:
        return jsonify({"error": str(exc)}), 400

    formats = []
    seen = set()
    for f in reversed(info.get("formats", [])):
        ext = f.get("ext", "")
        height = f.get("height")
        vcodec = f.get("vcodec", "none")
        acodec = f.get("acodec", "none")
        # Only include combined (video+audio) mp4 formats
        if ext == "mp4" and vcodec != "none" and acodec != "none" and height:
            label = f"{height}p"
            if label not in seen:
                seen.add(label)
                formats.append(
                    {
                        "format_id": f["format_id"],
                        "label": label,
                        "height": height,
                        "filesize": f.get("filesize") or f.get("filesize_approx"),
                    }
                )

    # Fall back: offer best quality if no combined mp4 found
    if not formats:
        formats.append({
            "format_id": "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
            "label": "Best available",
            "height": None,
            "filesize": None,
        })

    formats.sort(key=lambda x: x.get("height") or 0, reverse=True)

    return jsonify(
        {
            "title": info.get("title", "video"),
            "thumbnail": info.get("thumbnail", ""),
            "duration": info.get("duration", 0),
            "formats": formats,
        }
    )


@app.route("/download", methods=["POST"])
def download():
    """Download a YouTube video and stream it back to the browser."""
    url = (request.json or {}).get("url", "").strip()
    format_id = (request.json or {}).get("format_id", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best")
    download_id = (request.json or {}).get("download_id", str(uuid.uuid4()))

    if not url or not _is_valid_youtube_url(url):
        return jsonify({"error": "Please enter a valid YouTube URL."}), 400

    tmpdir = tempfile.mkdtemp()
    output_template = os.path.join(tmpdir, "%(title)s.%(ext)s")

    ydl_opts = {
        "format": format_id,
        "outtmpl": output_template,
        "quiet": True,
        "no_warnings": True,
        "merge_output_format": "mp4",
        "progress_hooks": [_make_progress_hook(download_id)],
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            title = info.get("title", "video")
    except yt_dlp.utils.DownloadError as exc:
        return jsonify({"error": str(exc)}), 400

    # Find the downloaded file
    files = [f for f in os.listdir(tmpdir) if os.path.isfile(os.path.join(tmpdir, f))]
    if not files:
        return jsonify({"error": "Download failed – no file produced."}), 500

    filepath = os.path.join(tmpdir, files[0])
    safe_title = re.sub(r'[^\w\s\-.]', '', title).strip() or "video"
    download_name = f"{safe_title}.mp4"

    def generate():
        try:
            with open(filepath, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    yield chunk
        finally:
            # Clean up temp files after streaming
            try:
                os.remove(filepath)
                os.rmdir(tmpdir)
            except OSError:
                pass

    headers = {
        "Content-Disposition": f'attachment; filename="{download_name}"',
        "Content-Type": "video/mp4",
        "X-Content-Type-Options": "nosniff",
    }
    filesize = os.path.getsize(filepath)
    if filesize:
        headers["Content-Length"] = str(filesize)

    return Response(generate(), headers=headers, status=200)


@app.route("/progress/<download_id>")
def progress(download_id: str):
    """Server-Sent Events stream for download progress."""
    import json as _json
    import time

    def stream():
        while True:
            with _progress_lock:
                data = _progress.get(download_id, {"status": "waiting", "percent": 0})
            yield f"data: {_json.dumps(data)}\n\n"
            if data.get("status") in ("finished", "error"):
                with _progress_lock:
                    _progress.pop(download_id, None)
                break
            time.sleep(0.5)

    return Response(stream(), mimetype="text/event-stream")


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=False)
