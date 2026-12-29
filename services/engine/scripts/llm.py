"""Claude through the Anthropic API, shaped like the CLI backend's client.

The extractors call `client.messages.create(tools=[...])` and read one
tool_use block. This adapter turns the tool's schema into a structured output
request (forced tool use is rejected by newer models) and hands the parsed
JSON back in that same shape, so grounding and validation stay identical
whichever backend produced the text.
"""

import json
import os
from types import SimpleNamespace

import anthropic


class LLMNotConfigured(RuntimeError):
    """No Anthropic credentials on this server."""


class LLMUnavailable(RuntimeError):
    """A temporary failure; trying again later can succeed."""


class LLMRejected(RuntimeError):
    """The request or its answer is unusable; repeating it will not help."""


def _strict(schema):
    if isinstance(schema, dict):
        out = {k: _strict(v) for k, v in schema.items()}
        if out.get("type") == "object":
            out["additionalProperties"] = False
        return out
    return [_strict(v) for v in schema] if isinstance(schema, list) else schema


class AnthropicClient:
    def __init__(self, client=None):
        if client is None:
            if not os.environ.get("ANTHROPIC_API_KEY"):
                raise LLMNotConfigured("ANTHROPIC_API_KEY is not set on the analysis service")
            client = anthropic.Anthropic(timeout=240.0, max_retries=0)  # The job queue retries.
        self._client = client
        self.messages = self

    def create(self, *, model, messages, tools, **_ignored):
        try:
            response = self._client.messages.create(
                model=model,
                max_tokens=16000,
                messages=messages,
                output_config={"format": {"type": "json_schema", "schema": _strict(tools[0]["input_schema"])}},
            )
        except (anthropic.AuthenticationError, anthropic.PermissionDeniedError) as exc:
            raise LLMNotConfigured("the Anthropic API key was rejected") from exc
        except (anthropic.RateLimitError, anthropic.APIConnectionError) as exc:
            raise LLMUnavailable("the Anthropic API is busy or unreachable") from exc
        except anthropic.APIStatusError as exc:
            kind = LLMUnavailable if exc.status_code >= 500 else LLMRejected
            raise kind(f"the Anthropic API answered with status {exc.status_code}") from exc
        if response.stop_reason != "end_turn":
            raise LLMRejected(f"the model returned no usable answer ({response.stop_reason})")
        text = next((b.text for b in reversed(response.content) if b.type == "text"), "")
        try:
            data = json.loads(text)
        except json.JSONDecodeError as exc:
            raise LLMRejected("the model's answer was not valid JSON") from exc
        return SimpleNamespace(content=[SimpleNamespace(type="tool_use", input=data)])
