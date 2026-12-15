defmodule ChatServiceWeb.Endpoint do
  use Phoenix.Endpoint, otp_app: :chat_service

  # Live socket: carries viewer chat (ChatChannel) and the auction
  # relay (LiveChannel). Browser clients connect cross-origin from the
  # deployed frontend origin, so check_origin must allow it explicitly
  # (Phoenix otherwise only allows the endpoint's own host).
  socket "/socket", ChatServiceWeb.UserSocket,
    websocket: [
      timeout: 60_000,
      check_origin: [
        "https://whatnot-clone5.roshanbabubl.workers.dev",
        "http://localhost:5173",
        "http://127.0.0.1:5173"
      ]
    ],
    longpoll: false

  plug Plug.RequestId

  plug Plug.Parsers,
    parsers: [:urlencoded, :multipart, :json],
    pass: ["*/*"],
    json_decoder: Phoenix.json_library()

  plug Plug.MethodOverride
  plug Plug.Head

  plug ChatServiceWeb.Router
end
