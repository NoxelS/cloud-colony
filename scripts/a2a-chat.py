# /// script
# requires-python = ">=3.10"
# dependencies = ["python-dotenv", "rich"]
# ///
"""Chat with a colonist through LiteLLM: uv run scripts/a2a-chat.py [agent-name]."""

import json
import os
import sys
import uuid
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_json(url, api_key, body=None):
    headers = {
        "Authorization": f"Bearer {api_key}",
        "A2A-Version": "1.0",
        "User-Agent": "Cloud-Colony-Chat/1.0",
        "Accept": "application/json",
    }
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    try:
        with build_opener(NoRedirect()).open(Request(url, data=data, headers=headers), timeout=600) as response:
            return json.load(response)
    except HTTPError as error:
        raise ValueError(f"Gateway returned HTTP {error.code} for {urlsplit(url).path}") from error

def sse_events(response):
    event_data = []
    for raw_line in response:
        line = raw_line.decode("utf-8").rstrip("\r\n")
        if line.startswith("data:"):
            event_data.append(line[5:].lstrip())
        elif not line and event_data:
            data = "\n".join(event_data)
            event_data.clear()
            if data != "[DONE]":
                try:
                    yield json.loads(data)
                except json.JSONDecodeError as error:
                    raise ValueError("LiteLLM returned an invalid A2A stream event.") from error
    if event_data:
        data = "\n".join(event_data)
        if data != "[DONE]":
            try:
                yield json.loads(data)
            except json.JSONDecodeError as error:
                raise ValueError("LiteLLM returned an invalid A2A stream event.") from error


def request_sse(url, api_key, body):
    headers = {
        "Authorization": f"Bearer {api_key}",
        "A2A-Version": "1.0",
        "User-Agent": "Cloud-Colony-Chat/1.0",
        "Accept": "text/event-stream",
        "Content-Type": "application/json",
    }
    try:
        with build_opener(NoRedirect()).open(
            Request(url, data=json.dumps(body).encode(), headers=headers), timeout=600
        ) as response:
            yield from sse_events(response)
    except HTTPError as error:
        raise ValueError(f"Gateway returned HTTP {error.code} for {urlsplit(url).path}") from error


def _parts_text(parts, separator="\n"):
    return separator.join(part["text"] for part in parts if "text" in part)


def _answer_text(result):
    answer = result.get("message") or result.get("task") or result
    parts = list(answer.get("parts", []))
    status_parts = answer.get("status", {}).get("message", {}).get("parts", [])
    status_text = _parts_text(status_parts)
    parts += status_parts
    for artifact in answer.get("artifacts", []):
        artifact_parts = artifact.get("parts", [])
        if _parts_text(artifact_parts) != status_text:
            parts += artifact_parts
    return _parts_text(parts), answer


def _stream_payload(frame):
    result = frame.get("result", frame)
    if not isinstance(result, dict):
        return None, None
    payload = result.get("payload", result)
    if not isinstance(payload, dict):
        return None, None
    if "$case" in payload:
        return payload["$case"], payload.get("value") or {}
    event_names = (
        ("task", "task"),
        ("message", "message"),
        ("statusUpdate", "statusUpdate"),
        ("status_update", "statusUpdate"),
        ("artifactUpdate", "artifactUpdate"),
        ("artifact_update", "artifactUpdate"),
    )
    for key, kind in event_names:
        if key in payload:
            return kind, payload[key] or {}
    return None, None


def _is_completed(status):
    state = status.get("state") if isinstance(status, dict) else None
    return state == 3 or str(state).upper() in ("TASK_STATE_COMPLETED", "COMPLETED")


def list_agents(origin, api_key):
    agents = request_json(f"{origin}/v1/agents", api_key)
    if not isinstance(agents, list):
        raise ValueError("LiteLLM returned an invalid agent list.")
    return [
        (
            agent["agent_id"],
            agent.get("agent_name") or agent["agent_id"],
            (agent.get("agent_card_params") or {}).get("description") or agent.get("description") or "",
        )
        for agent in agents
    ]


def send_message(url, api_key, text, context_id, streaming=False, console=None):
    message = {"messageId": str(uuid.uuid4()), "role": "ROLE_USER", "parts": [{"text": text}]}
    if context_id:
        message["contextId"] = context_id
    body = {
        "jsonrpc": "2.0",
        "id": str(uuid.uuid4()),
        "method": "SendStreamingMessage" if streaming else "SendMessage",
        "params": {"message": message},
    }
    if not streaming:
        result = request_json(url, api_key, body)
        if "error" in result:
            raise ValueError(result["error"].get("message", "A2A request failed"))
        result = result["result"]
        text, answer = _answer_text(result)
        if not text:
            state = answer.get("status", {}).get("state", "unknown")
            raise ValueError(f"Agent returned no text (task state: {state}).")
        return (
            text,
            answer.get("contextId") or result.get("contextId") or context_id,
            text,
        )

    final_task = None
    final_message = None
    final_status = None
    task_id = ""
    current_context_id = context_id
    artifacts = {}
    rendered = False

    def update_artifact(artifact, append):
        nonlocal rendered
        artifact_id = artifact.get("artifactId") or artifact.get("artifact_id")
        if not artifact_id:
            return
        incoming_parts = list(artifact.get("parts", []))
        previous = artifacts.get(artifact_id)
        previous_parts = previous.get("parts", []) if previous else []
        previous_text = _parts_text(previous_parts, "")
        incoming_text = _parts_text(incoming_parts, "")
        if append:
            merged_text = previous_text + incoming_text
            parts = [{"text": merged_text}] if merged_text else previous_parts + incoming_parts
            visible = incoming_text
        else:
            parts = [{"text": incoming_text}] if incoming_text else incoming_parts
            if previous is None or incoming_text.startswith(previous_text):
                visible = incoming_text[len(previous_text) :] if previous is not None else incoming_text
            elif incoming_text == previous_text:
                visible = ""
            else:
                if previous_text and console is not None:
                    console.print("\nResult revised:\n", style="grey50", end="", markup=False, highlight=False)
                visible = incoming_text
        artifacts[artifact_id] = {**artifact, "parts": parts}
        if visible and console is not None:
            console.print(visible, style="grey50", end="", soft_wrap=True, markup=False, highlight=False)
            console.file.flush()
            rendered = True

    try:
        for frame in request_sse(url, api_key, body):
            if not isinstance(frame, dict):
                raise ValueError("LiteLLM returned an invalid A2A stream event.")
            error = frame.get("error")
            if error:
                message = error.get("message") if isinstance(error, dict) else None
                raise ValueError(message or "A2A request failed")
            kind, event = _stream_payload(frame)
            if not isinstance(event, dict):
                continue
            if kind == "task":
                final_task = event
                task_id = event.get("id") or task_id
                current_context_id = event.get("contextId") or current_context_id
                final_status = event.get("status") or final_status
                for artifact in event.get("artifacts", []):
                    update_artifact(artifact, False)
            elif kind == "message":
                final_message = event
                current_context_id = event.get("contextId") or current_context_id
            elif kind == "statusUpdate":
                final_status = event.get("status")
                task_id = event.get("taskId") or task_id
                current_context_id = event.get("contextId") or current_context_id
                if final_task is not None:
                    final_task["status"] = final_status
            elif kind == "artifactUpdate":
                task_id = event.get("taskId") or task_id
                current_context_id = event.get("contextId") or current_context_id
                if event.get("artifact"):
                    update_artifact(event["artifact"], event.get("append", False))
    except (OSError, ValueError):
        if rendered and console is not None:
            console.print()
        raise

    if final_task is None and final_message is not None and final_status is None:
        text, answer = _answer_text({"message": final_message})
        if rendered and console is not None:
            console.print()
        if not text:
            raise ValueError("Agent returned no text.")
        return text, answer.get("contextId") or current_context_id, text

    if not _is_completed(final_status):
        if rendered and console is not None:
            console.print()
        status_text = (
            _parts_text(final_status.get("message", {}).get("parts", []))
            if isinstance(final_status, dict)
            else ""
        )
        raise ValueError(status_text or "A2A stream ended before the task completed.")

    if final_task is None:
        final_task = {"id": task_id, "contextId": current_context_id}
    final_task["status"] = final_status
    final_task["artifacts"] = list(artifacts.values())
    text, answer = _answer_text({"task": final_task})
    if rendered and console is not None:
        console.print()
    if not text:
        state = final_status.get("state", "unknown")
        raise ValueError(f"Agent returned no text (task state: {state}).")
    status_text = _parts_text(final_status.get("message", {}).get("parts", []))
    artifact_texts = [_parts_text(artifact.get("parts", [])) for artifact in artifacts.values()]
    final_display = (
        status_text
        if rendered and status_text and status_text not in artifact_texts
        else "" if rendered else text
    )
    return text, answer.get("contextId") or current_context_id, final_display



def main():
    from dotenv import load_dotenv
    from rich.console import Console
    from rich.prompt import Prompt
    from rich.text import Text

    console = Console()
    load_dotenv()
    if len(sys.argv) > 2:
        raise ValueError("Usage: uv run scripts/a2a-chat.py [agent-name]")
    base, key = os.getenv("LITELLM_BASE_URL", ""), os.getenv("LITELLM_API_KEY", "")
    parsed = urlsplit(base)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or not key:
        raise ValueError("Set LITELLM_BASE_URL and LITELLM_API_KEY in .env or the environment.")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    agents = list_agents(origin, key)
    if not agents:
        raise ValueError("LiteLLM returned no agents available to this API key.")
    for index, (_, name, description) in enumerate(agents, 1):
        console.print(Text(f"{index}. {name}") + (Text(f" — {description}", style="dim") if description else Text()))
    default = next((str(i) for i, (agent_id, name, _) in enumerate(agents, 1)
                    if len(sys.argv) == 2 and sys.argv[1] in (agent_id, name)), "1")
    selection = Prompt.ask("Select an agent", choices=[str(i) for i in range(1, len(agents) + 1)], default=default)
    agent_id, selected, _ = agents[int(selection) - 1]
    url = f"{origin}/a2a/{quote(agent_id, safe='')}"
    card = request_json(f"{url}/.well-known/agent-card.json", key)
    console.print(f"[bold]Agent card:[/bold] {card.get('name', selected)}")
    if card.get("description"):
        console.print(card["description"])
    console.print(f"Chatting with {selected}. Type /quit to exit.")
    console.print("[dim]Context IDs are reused; conversation memory depends on the agent.[/dim]")
    context_id = None
    while True:
        try:
            text = Prompt.ask("[cyan]You[/cyan]").strip()
            if text == "/quit":
                break
            if not text:
                continue
            streaming = card.get("capabilities", {}).get("streaming") is True
            answer, context_id, final_display = send_message(
                url, key, text, context_id, streaming=streaming, console=console
            )
            if final_display:
                console.print(Text(f"{selected}: ", style="green") + Text(final_display, style="green"))
        except (EOFError, KeyboardInterrupt):
            break
        except (ValueError, OSError, KeyError) as error:
            console.print(f"[red]Error:[/red] {error}")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError) as error:
        print(f"Error: {error}", file=sys.stderr)
        sys.exit(1)
    except (EOFError, KeyboardInterrupt):
        pass
