import Config

if System.get_env("PHX_SERVER") do
  config :chat_service, ChatServiceWeb.Endpoint, server: true
end

if config_env() == :prod do
  secret_key_base =
    System.get_env("SECRET_KEY_BASE") ||
      raise """
      environment variable SECRET_KEY_BASE is missing.
      Generate one with: mix phx.gen.secret
      """

  jwt_secret =
    System.get_env("JWT_SECRET_KEY") ||
      raise """
      environment variable JWT_SECRET_KEY is missing.
      It must match the FastAPI backend's JWT_SECRET_KEY so Phoenix can
      verify backend session tokens on socket connect.
      """

  host = System.get_env("PHX_HOST") || "example.com"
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
