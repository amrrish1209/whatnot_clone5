defmodule ChatService.MixProject do
  use Mix.Project

  def project do
    [
      app: :chat_service,
      version: "0.1.0",
      elixir: "~> 1.14",
      start_permanent: Mix.env() == :prod,
      deps: deps(),
      releases: releases()
    ]
  end

  # Standalone OTP release (erts included) so the Docker runner image
  # does not need Erlang installed.
  defp releases do
    [
      chat_service: [
        include_erts: true,
        steps: [:assemble, :tar],
        applications: [chat_service: :permanent]
      ]
    ]
  end

  def application do
    [
      mod: {ChatService.Application, []},
      extra_applications: [:logger, :runtime_tools]
    ]
  end

  defp deps do
    [
      {:phoenix, "~> 1.7.14"},
      {:phoenix_html, "~> 4.1"},
      {:bandit, "~> 1.5"},
      {:jason, "~> 1.4"},
      {:jose, "~> 1.11"},
      {:websockex, "~> 0.4.3"}
    ]
  end
end
