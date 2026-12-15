defmodule ChatServiceWeb.LiveChannel do
  @moduledoc """
  Auction transport channel (topic "live:<stream_id>").

  Like the real Whatnot Live Service, ONE Phoenix microservice carries
  both chat (ChatChannel) and the live auction feed (this channel).
  The auction *engine* (atomic bids, timers, anti-sniping, orders)
  stays authoritative in FastAPI; this channel is a per-viewer relay:
  it opens a FastAPI room WebSocket authenticated as the joining user,
  forwards client commands (`pin_item`, `start_auction`, `place_bid`,
  `buy_now`, offers, giveaways, stage mode...) down that connection,
  and pushes every FastAPI frame (auction:started, bid:placed,
  auction:ended, store:updated, viewer counts, errors...) back to the
  Phoenix client verbatim. No auction logic lives here, so behaviour
  is identical whether a viewer is connected via Phoenix or directly.
  """

  use Phoenix.Channel

  alias ChatServiceWeb.FastApiWsClient

  @impl true
  def join("live:" <> stream_id, _params, socket) do
    base =
      Application.get_env(:chat_service, :fastapi_ws_url, "wss://whatnot-clone5.onrender.com")
      |> String.trim_trailing("/")

    token = socket.assigns[:backend_token]
    url = "#{base}/ws/stream/#{stream_id}?token=#{token}"

    case FastApiWsClient.start_link(url, self()) do
      {:ok, pid} -> {:ok, assign(socket, :fastapi_pid, pid)}
      {:error, reason} -> {:error, %{reason: "upstream_unavailable", detail: inspect(reason)}}
    end
  end

  def join(_topic, _params, _socket) do
    {:error, %{reason: "invalid_topic"}}
  end

  @impl true
  def handle_in("cmd", %{"payload" => payload}, socket) when is_map(payload) do
    case WebSockex.send_frame(socket.assigns.fastapi_pid, {:text, Jason.encode!(payload)}) do
      :ok -> {:reply, :ok, socket}
      {:error, _} -> {:reply, {:error, %{reason: "upstream_unavailable"}}, socket}
    end
  end

  def handle_in(_event, _payload, socket) do
    {:reply, {:error, %{reason: "invalid"}}, socket}
  end

  @impl true
  def handle_info({:fastapi_frame, frame}, socket) do
    case Jason.decode(frame) do
      {:ok, %{"type" => type} = msg} when is_binary(type) ->
        push(socket, type, msg)
        {:noreply, socket}

      _ ->
        {:noreply, socket}
    end
  end

  def handle_info(_msg, socket), do: {:noreply, socket}

  @impl true
  def terminate(_reason, socket) do
    if pid = socket.assigns[:fastapi_pid] do
      # WebSockex.stop/1 does not exist; the client is a GenServer.
      try do
        GenServer.stop(pid)
      catch
        :exit, _ -> :ok
      end
    end

    :ok
  end
end
