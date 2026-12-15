defmodule ChatServiceWeb.FastApiWsClient do
  @moduledoc """
  WebSockex client holding ONE FastAPI room connection per Phoenix
  viewer (authenticated with that viewer's own backend JWT, passed by
  LiveChannel at join). Frames from FastAPI are forwarded to the owning
  channel process as {:fastapi_frame, binary}; channel commands are
  sent back down the same connection. The auction engine, timers and
  persistence stay entirely in FastAPI — this is transport only.
  """

  use WebSockex

  def start_link(url, owner) when is_pid(owner) do
    WebSockex.start_link(url, __MODULE__, owner, [])
  end

  # No init/1 callback in WebSockex: the start_link state (owner pid)
  # is carried through handle_connect/handle_frame directly.
  @impl true
  def handle_connect(_conn, owner), do: {:ok, owner}

  @impl true
  def handle_frame({:text, frame}, owner) do
    send(owner, {:fastapi_frame, frame})
    {:ok, owner}
  end

  def handle_frame(_frame, owner), do: {:ok, owner}
end
