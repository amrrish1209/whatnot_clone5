import Config

config :chat_service, ChatServiceWeb.Endpoint,
  url: [host: "localhost"],
  adapter: Bandit.PhoenixAdapter,
  http: [ip: {127, 0, 0, 1}, port: 4001],
  secret_key_base: "dev-only-secret-key-base-change-me-in-production-0123456789abcdef",
  pubsub_server: ChatService.PubSub,
  render_errors: [
    formats: [html: ChatServiceWeb.ErrorHTML, json: ChatServiceWeb.ErrorJSON],
    layout: false
  ]

# Shared secret with the FastAPI backend: Phoenix verifies the backend's
# session JWT (HS256) on socket connect. Dev default matches the
# backend's dev default; production overrides via JWT_SECRET_KEY env.
config :chat_service,
  jwt_secret: System.get_env("JWT_SECRET_KEY") || "dev-only-change-me-with-a-long-random-secret-value"

config :phoenix, :json_library, Jason

config :logger, level: :info

import_config "#{config_env()}.exs"
