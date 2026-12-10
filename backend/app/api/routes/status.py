import json

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.core.config import settings
from app.core.security import (
    decode_oidc_session_token,
    decode_token,
    oidc_session_cookie_name,
    origin_is_allowed,
)
from app.services import status_broadcast

router = APIRouter()


@router.websocket("/ws/status")
async def ws_status(websocket: WebSocket) -> None:
    # Accept first so we can send a close frame with a reason code
    await websocket.accept()
    if not origin_is_allowed(websocket.headers.get("origin")):
        await websocket.close(code=1008)  # Policy Violation
        return

    if settings.auth_mode == "oidc":
        cookie_token = websocket.cookies.get(oidc_session_cookie_name(), "")
        if not cookie_token or decode_oidc_session_token(cookie_token) is None:
            await websocket.close(code=1008)
            return
    else:
        # Local mode: the bearer token arrives as the first message.
        try:
            raw = await websocket.receive_text()
            try:
                payload = json.loads(raw)
                token = payload.get("token", "")
            except (json.JSONDecodeError, AttributeError):
                token = ""
            if not token or not decode_token(token):
                await websocket.close(code=1008)
                return
        except WebSocketDisconnect:
            return

    status_broadcast.register(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        # Any error must release the slot, else the dead socket stays in the pool.
        status_broadcast.drop(websocket)
