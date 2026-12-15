defmodule ChatServiceWeb.UserSocketTest do
  use ExUnit.Case, async: true

  alias ChatServiceWeb.UserSocket

  defp sign_token(claims) do
    secret = Application.get_env(:chat_service, :jwt_secret)
    jwk = JOSE.JWK.create(%{"kty" => "oct", "k" => Base.url_encode64(secret, padding: false)})

    %JOSE.JWT{fields: claims}
    |> JOSE.JWT.sign(jwk, %{"alg" => "HS256"})
    |> JOSE.JWS.compact()
  end

  defp socket_stub do
    %Phoenix.Socket{endpoint: ChatServiceWeb.Endpoint, transport: :websocket}
  end

  test "connect accepts a valid backend session token" do
    now = System.os_time(:second)

    token =
      sign_token(%{
        "sub" => "7",
        "username" => "fred",
        "email" => "fred@example.com",
        "role" => "buyer",
        "iat" => now,
        "exp" => now + 3600
      })

    assert {:ok, socket} = UserSocket.connect(%{"token" => token}, socket_stub(), %{})
    assert socket.assigns.current_user == %{id: "7", username: "fred"}
  end

  test "connect rejects garbage and expired tokens" do
    now = System.os_time(:second)

    assert :error = UserSocket.connect(%{"token" => "garbage"}, socket_stub(), %{})

    expired =
      sign_token(%{
        "sub" => "7",
        "username" => "fred",
        "iat" => now - 7200,
        "exp" => now - 3600
      })

    assert :error = UserSocket.connect(%{"token" => expired}, socket_stub(), %{})
    assert :error = UserSocket.connect(%{}, socket_stub(), %{})
  end
end
