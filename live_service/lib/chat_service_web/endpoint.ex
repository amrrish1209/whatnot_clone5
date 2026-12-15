defmodule ChatServiceWeb.Endpoint do
  use Phoenix.Endpoint, otp_app: :chat_service

  # Chat-only socket. Auctions/timers stay on the FastAPI backend; this
  # endpoint only carries viewer chat messages over Phoenix Channels.
  socket "/socket", ChatServiceWeb.UserSocket,
    websocket: [timeout: 60_000],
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
