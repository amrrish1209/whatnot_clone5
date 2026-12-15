defmodule ChatServiceWeb.ErrorJSON do
  @moduledoc """
  JSON error rendering for the API/socket-only Live Service.
  """

  def render(template, _assigns) do
    %{errors: %{detail: Phoenix.Controller.status_message_from_template(template)}}
  end
end
