defmodule ChatServiceWeb.ChatChannelTest do
  use Phoenix.ChannelTest

  @endpoint ChatServiceWeb.Endpoint

  setup do
    socket =
      socket(ChatServiceWeb.UserSocket, %{}, %{
        current_user: %{id: "42", username: "tester"}
      })

    {:ok, _, socket} = subscribe_and_join(socket, ChatServiceWeb.ChatChannel, "chat:1")
    %{socket: socket}
  end

  test "broadcasts trimmed messages with sender identity", %{socket: socket} do
    push(socket, "new_msg", %{"body" => "  hello room  "})

    assert_broadcast "new_msg", %{
      username: "tester",
      user_id: "42",
      body: "hello room"
    }
  end

  test "rejects empty messages", %{socket: socket} do
    ref = push(socket, "new_msg", %{"body" => "   "})
    assert_reply ref, :error, %{reason: "empty"}
  end

  test "rejects overlong messages", %{socket: socket} do
    ref = push(socket, "new_msg", %{"body" => String.duplicate("a", 501)})
    assert_reply ref, :error, %{reason: "too_long"}
  end

  test "rate-limits rapid-fire messages", %{socket: socket} do
    push(socket, "new_msg", %{"body" => "first"})
    assert_broadcast "new_msg", %{body: "first"}

    ref = push(socket, "new_msg", %{"body" => "second too soon"})
    assert_reply ref, :error, %{reason: "slow_down"}
  end
end
