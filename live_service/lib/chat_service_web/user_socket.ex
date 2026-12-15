defmodule ChatServiceWeb.UserSocket do
  @moduledoc """
  Phoenix socket for the chat-only Live Service.

  Connect params carry the backend session JWT (HS256, shared
  JWT_SECRET_KEY with FastAPI). Verified here with JOSE; the username
  defaults to the token's `username` claim (issued by the backend),
  falling back to the client-supplied display_name, then the email
  prefix. Chat identity is therefore anchored to the verified token's
  subject; display_name is only a fallback for older tokens.
  """

  use Phoenix.Socket

  channel "chat:*", ChatServiceWeb.ChatChannel
  channel "live:*", ChatServiceWeb.LiveChannel

  @impl true
  def connect(params, socket, _connect_info) do
    case verify_token(params["token"]) do
      {:ok, claims} ->
        username =
          claims["username"] || params["display_name"] ||
            email_prefix(claims["email"]) || "Guest"

        current_user = %{id: to_string(claims["sub"]), username: to_string(username)}

        # Keep the backend token in assigns so LiveChannel can open the
        # per-viewer FastAPI relay connection as this user. (Assigns are
        # server-side only; they are never sent to the client.)
        {:ok,
         socket
         |> assign(:current_user, current_user)
         |> assign(:backend_token, params["token"])}

      _ ->
        :error
    end
  end

  # nil id: allow the same user in multiple tabs/devices at once
  # (Phoenix would otherwise disconnect the previous socket).
  @impl true
  def id(_socket), do: nil

  defp email_prefix(email) when is_binary(email) do
    email |> String.split("@") |> List.first()
  end

  defp email_prefix(_), do: nil

  defp verify_token(token) when is_binary(token) and token != "" do
    secret = Application.get_env(:chat_service, :jwt_secret, "")

    if secret == "" do
      {:error, :not_configured}
    else
      jwk = JOSE.JWK.create(%{"kty" => "oct", "k" => Base.url_encode64(secret, padding: false)})

      case JOSE.JWT.verify_strict(jwk, token, ["HS256"]) do
        {true, %JOSE.JWT{fields: claims}, _jwk} ->
          if expired?(claims), do: {:error, :expired}, else: {:ok, claims}

        _ ->
          {:error, :invalid}
      end
    end
  end

  defp verify_token(_), do: {:error, :missing}

  defp expired?(%{"exp" => exp}) when is_integer(exp) do
    exp < System.os_time(:second) - 10
  end

  defp expired?(_claims), do: true
end
