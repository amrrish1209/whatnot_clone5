defmodule ChatServiceWeb.ChatChannel do
  @moduledoc """
  Chat-only Phoenix channel (one topic per stream: "chat:<stream_id>").

  Handles ONLY viewer chat messages. Bids, auction timers, offers,
  giveaways and all other live-room events stay on the FastAPI auction
  WebSocket — this service deliberately knows nothing about them.
  Messages are ephemeral broadcasts (no persistence), matching the
  previous FastAPI chat behaviour apart from the transport.
  """

  use Phoenix.Channel

  @max_length 500
  @min_interval_ms 800

  @impl true
  def join("chat:" <> stream_id, _params, socket) do
    # Initialize last_msg_at in the past: Erlang's monotonic clock may
    # start near zero/negative, so defaulting to 0 would wrongly trip
    # the rate limit on the very first message.
    socket =
      socket
      |> assign(:stream_id, stream_id)
      |> assign(:last_msg_at, System.monotonic_time(:millisecond) - @min_interval_ms)

    {:ok, socket}
  end

  def join(_topic, _params, _socket) do
    {:error, %{reason: "invalid_topic"}}
  end

  @impl true
  def handle_in("new_msg", %{"body" => body}, socket) when is_binary(body) do
    text = String.trim(body)
    now = System.monotonic_time(:millisecond)
    last = Map.get(socket.assigns, :last_msg_at, 0)

    cond do
      text == "" ->
        {:reply, {:error, %{reason: "empty"}}, socket}

      String.length(text) > @max_length ->
        {:reply, {:error, %{reason: "too_long"}}, socket}

      now - last < @min_interval_ms ->
        {:reply, {:error, %{reason: "slow_down"}}, socket}

      true ->
        current_user = socket.assigns.current_user

        msg = %{
          id: Integer.to_string(System.unique_integer([:positive, :monotonic])),
          username: current_user.username,
          user_id: current_user.id,
          body: text,
          inserted_at: DateTime.utc_now() |> DateTime.to_iso8601()
        }

        broadcast!(socket, "new_msg", msg)
        {:reply, :ok, assign(socket, :last_msg_at, now)}
    end
  end

  def handle_in(_event, _payload, socket) do
    {:reply, {:error, %{reason: "invalid"}}, socket}
  end
end
