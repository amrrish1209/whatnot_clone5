defmodule ChatServiceWeb.LiveChannelTest do
  use Phoenix.ChannelTest

  @endpoint ChatServiceWeb.Endpoint

  # NOTE: the happy-path frame relay (FastAPI -> Phoenix client) needs a
  # live FastAPI WebSocket server, so it is covered end-to-end against
  # the deployed services rather than in this unit suite. What IS
  # covered here: join behaviour when the upstream is unreachable
  # (test env points fastapi_ws_url at a dead local port) and topic
  # validation. The frontend falls back to its direct FastAPI socket
  # whenever this channel is not joined, so a failed upstream join
  # degrades gracefully instead of breaking the room.
  setup do
    socket =
      socket(ChatServiceWeb.UserSocket, %{"token" => "test-token"}, %{
        current_user: %{id: "42", username: "tester"},
        backend_token: "test-token"
      })

    %{socket: socket}
  end

  test "join fails cleanly when the FastAPI upstream is unreachable", %{socket: socket} do
    assert {:error, %{reply: %{reason: "upstream_unavailable"}}} =
             subscribe_and_join(socket, ChatServiceWeb.LiveChannel, "live:1")
  end

  test "join rejects non-live topics", %{socket: socket} do
    assert {:error, %{reply: %{reason: "invalid_topic"}}} =
             subscribe_and_join(socket, ChatServiceWeb.LiveChannel, "bogus:1")
  end
end
