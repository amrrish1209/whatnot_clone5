import Config

config :chat_service, ChatServiceWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  server: false

config :chat_service, jwt_secret: "test-secret-key-for-channel-tests-only-0123456789"

# Deliberately unreachable: LiveChannel join must fail cleanly (and the
# frontend falls back to its direct FastAPI socket).
config :chat_service, fastapi_ws_url: "ws://127.0.0.1:9"

config :logger, level: :warning
