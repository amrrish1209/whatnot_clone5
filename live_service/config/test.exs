import Config

config :chat_service, ChatServiceWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  server: false

config :chat_service, jwt_secret: "test-secret-key-for-channel-tests-only-0123456789"

config :logger, level: :warning
