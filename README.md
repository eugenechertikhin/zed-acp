# Quiet Codex for Zed

[Русская версия](README-RU.md)

Quiet Codex groups consecutive Codex actions into a single collapsible card labeled "Model actions". Messages, questions, and permission requests stay visible in the chat. Expand the card to see which commands ran, what they printed, and why they failed.

Here’s how a conversation looks in Zed. The card labels are currently in Russian.

```text
You      Run the tests.
         ▶ Model actions: 3 · errors: 1 · 2.4 с
Codex    One test failed. Would you like to see the diff between the expected and actual results?
```

The card shows an error count when a tool reports a `failed` status, a command exits with a nonzero code, or a process receives a termination signal.

## How it works

```text
Zed  ↔  quiet-codex.mjs  ↔  codex-acp
```

Zed runs the [proxy script](src/quiet-codex.mjs) using Node.js. The script starts `codex-acp` and relays [Agent Client Protocol](https://agentclientprotocol.com/) messages over standard input and output.

Within each session, the proxy groups consecutive actions, plans, and streamed reasoning text into one card. It sends the first update immediately and batches subsequent updates at 350 ms intervals. Before forwarding a user or agent message, the proxy sends any pending changes and closes the group.

## Installation

You’ll need Zed, Node.js 20 or later, and a configured `codex-acp` executable. The proxy is written in JavaScript and uses only built-in Node.js modules. No build step or npm dependencies are required.

On macOS or Linux, run these commands from the project root.

```sh
mkdir -p "$HOME/.config/zed/agents"
cp src/quiet-codex.mjs "$HOME/.config/zed/agents/quiet-codex.mjs"
```

## Configure Zed

Open `settings.json` in Zed. If you already have an `agent_servers` section, add or update only the `codex-acp` entry. Keep your other settings intact.

This example assumes you’re using macOS and installed the adapter through Zed’s registry.

```json
{
  "agent_servers": {
    "codex-acp": {
      "type": "custom",
      "command": "node",
      "args": [
        "/Users/username/.config/zed/agents/quiet-codex.mjs",
        "/Users/username/Library/Application Support/Zed/external_agents/registry/npx/codex-acp/node_modules/.bin/codex-acp"
      ]
    }
  }
}
```

Replace both paths in `args` with absolute paths on your system. The first points to the script you copied, and the second points to the `codex-acp` executable. The script passes any additional arguments to the adapter. If Zed can’t find `node`, set `command` to the path returned by `command -v node`.

Start Codex in Zed’s Agent Panel and ask it to run a short command such as `pwd`. You should see a "Model actions" card in the chat.

To update the proxy, copy the script again and restart Zed. An existing proxy process will keep using the previous version of the script.

## Limitations

- Actions appear as separate text blocks inside the card. You can’t collapse individual actions yet.
- The proxy forwards file diffs, images, interactive input, and mode changes to Zed without grouping them.
- If an action takes longer than 30 seconds or its events exceed 256,000 characters of JSON in total, the proxy forwards the original events to Zed. The command continues running.

## Tests

Run the test suite from the project root.

```sh
node --test
```

The [tests](test/quiet-codex.test.mjs) run the proxy with a local process that echoes incoming messages. They verify event grouping and forwarding without requiring Zed, Codex, or network access. They don’t check how Zed displays the cards.
