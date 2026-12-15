defmodule ChatServiceWeb.ErrorHTML do
  @moduledoc """
  Error page rendering (plain text statuses — this service is API/socket
  only, no browser pages).
  """

  def render(template, _assigns) do
    Phoenix.Controller.status_message_from_template(template)
  end
end
