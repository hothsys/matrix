"""Video export streaming state, shared by the handler methods."""

import threading

# Video export streaming state: session_id -> {path, file, mime}
_video_sessions = {}
_video_lock = threading.Lock()
