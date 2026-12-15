defmodule ChatServiceWeb.Router do
  use Phoenix.Router

  pipeline :api do
    plug :accepts, ["json"]
  end

  scope "/", ChatServiceWeb do
    pipe_through :api

    get "/health", HealthController, :index
  end
end
