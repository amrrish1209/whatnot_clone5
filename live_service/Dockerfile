# Chat-only Phoenix "Live Service" — release image.
# Render: create a Web Service from this repo with:
#   Dockerfile path: live_service/Dockerfile
#   Health check path: /health
#   Env: JWT_SECRET_KEY (same value as the FastAPI backend),
#        SECRET_KEY_BASE (generate), PHX_HOST (this service's hostname)

FROM elixir:1.17-alpine AS builder

WORKDIR /app

RUN apk add --no-cache build-base git

RUN mix local.hex --force && mix local.rebar --force

COPY mix.exs ./
RUN mix deps.get --only prod

COPY config ./config
COPY lib ./lib

RUN MIX_ENV=prod mix compile
# mix release evaluates runtime.exs; placeholders satisfy its prod
# guards at build time only (real values come from Render env at boot
# and are not baked into the release).
RUN MIX_ENV=prod \
    SECRET_KEY_BASE=build-time-placeholder-not-used-at-runtime-0123456789abcdef \
    JWT_SECRET_KEY=build-time-placeholder \
    mix release

# Runner MUST use the same base image as the builder: the Erlang crypto
# NIF links OpenSSL symbols from the builder's libcrypto, and a different
# (older) Alpine in the runner crashes at boot with
# "EVP_MD_CTX_get_size_ex: symbol not found".
FROM elixir:1.17-alpine

RUN apk add --no-cache openssl ncurses-libs libstdc++

WORKDIR /app

COPY --from=builder --chown=nobody:nogroup /app/_build/prod/rel/chat_service ./

USER nobody

ENV HOME=/app \
    MIX_ENV=prod \
    PORT=10000

EXPOSE 10000

CMD ["bin/chat_service", "start"]
