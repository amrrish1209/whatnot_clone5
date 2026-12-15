import Config

if System.get_env("PHX_SERVER") do
  config :chat_service, ChatServiceWeb.Endpoint, server: true
end

if config_env() == :prod do
  # Fallbacks keep the demo service bootable with zero env config.
  # SECRET_KEY_BASE only signs Phoenix endpoint tokens (this service
  # uses none — socket auth is our JWT via JOSE), so a committed demo
  # fallback is acceptable here; set a real SECRET_KEY_BASE env var in
  # production. JWT_SECRET_KEY has NO usable fallback (it must equal
  # the backend's custom secret): empty = socket auth rejects all
  # connections (fail-closed) until the env var is set on the service.
  secret_key_base =
    System.get_env("SECRET_KEY_BASE") ||
      "8361c152e7b8734bc09a7e432c0ce0aed0625410db847e7d5a3b18474e4f79ba"

  jwt_secret = System.get_env("JWT_SECRET_KEY") || ""

  host = System.get_env("PHX_HOST") || "whatnot-live.onrender.com"
  port = String.to_integer(System.get_env("PORT") || "4000")

  config :chat_service, ChatServiceWeb.Endpoint,
    url: [host: host, port: 443, scheme: "https"],
    http: [ip: {0, 0, 0, 0, 0, 0, 0, 0}, port: port],
    secret_key_base: secret_key_base,
    server: true

  config :chat_service, jwt_secret: jwt_secret
end

# FastAPI auction engine the LiveChannel relays to (per-viewer sockets).
# Set FASTAPI_WS_URL on the service to the backend's public WS origin.
config :chat_service,
  fastapi_ws_url:
    System.get_env("FASTAPI_WS_URL") || "wss://whatnot-clone5.onrender.com"
