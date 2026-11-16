import type {
  Activity,
  ApiRequestOptions,
  ChatRequest,
  Contact,
  Conversation,
  Message,
  Permission,
  Proposal,
  SecurityState,
} from "../types";
import {
  initialActivity,
  initialContacts,
  initialConversation,
  initialPermissions,
  initialPrivacy,
  initialRestrictions,
  initialSettings,
  initialWallet,
  scenarios,
} from "./data";
const clone = <T>(v: T): T => structuredClone(v);
let wallet = clone(initialWallet),
  contacts = clone(initialContacts),
  permissions = clone(initialPermissions),
  settings = clone(initialSettings),
  restrictions = clone(initialRestrictions),
  privacy = clone(initialPrivacy);
let conversations: Conversation[] = [clone(initialConversation)];
let activity: Activity[] = clone(initialActivity);
let security: SecurityState = {
  paused: false,
  vault: "Protected by backend",
  keyring: "Backend integration required",
  guardrails: "Mandatory protection active",
};
const reviewed = new Set<string>();
const replay = new Map<string, unknown>();
let failNext = false;
export function simulateFailure() {
  failNext = true;
}
function record(
  type: string,
  details: string,
  status: Activity["status"] = "Confirmed",
) {
  activity.unshift({
    id: crypto.randomUUID(),
    category: "agent",
    type,
    details,
    status,
    network: wallet.network,
    timestamp: new Date().toISOString(),
  });
}
export async function mockRequest<T>(
  path: string,
  method: string,
  body: unknown,
  options: ApiRequestOptions = {},
): Promise<T> {
  await new Promise<void>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DOMException("Request cancelled", "AbortError"));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Request cancelled", "AbortError"));
    };
    const timer = setTimeout(() => {
      options.signal?.removeEventListener("abort", abort);
      resolve();
    }, 250);
    options.signal?.addEventListener("abort", abort, { once: true });
  });
  if (failNext) {
    failNext = false;
    throw new Error(
      "Demo connection interrupted. Your change was not saved. Please retry.",
    );
  }
  if (options.idempotencyKey && replay.has(options.idempotencyKey))
    return clone(replay.get(options.idempotencyKey)) as T;
  const data = body as Record<string, unknown> | undefined;
  let result: unknown;
  if (path === "/api/wallet" && method === "GET") result = wallet;
  else if (path === "/api/wallet/connect") {
    wallet = { ...wallet, connected: true };
    result = wallet;
  } else if (path === "/api/wallet/disconnect") {
    wallet = { ...wallet, connected: false };
    result = wallet;
  } else if (path === "/api/wallet/network") {
    const network = String(data?.network);
    wallet = {
      ...wallet,
      network,
      chainId: network === "Sepolia" ? 11155111 : 1,
    };
    result = wallet;
  } else if (path === "/api/conversations" && method === "GET")
    result = conversations;
  else if (path === "/api/conversations" && method === "POST") {
    const c: Conversation = {
      id: crypto.randomUUID(),
      title: "New conversation",
      messages: [
        {
          id: crypto.randomUUID(),
          role: "assistant",
          timestamp: new Date().toISOString(),
          content: [
            {
              kind: "text",
              text: "How can I help with your wallet today? You’re always in control of every transaction.",
            },
          ],
        },
      ],
    };
    conversations.unshift(c);
    result = c;
  } else if (path === "/api/chat" && method === "POST") {
    const req = body as ChatRequest;
    const c = conversations.find((c) => c.id === req.conversationId);
    if (!c) throw new Error("Conversation not found.");
    const message = req.message;
    const user: Message = {
      id: crypto.randomUUID(),
      role: "user",
      content: [{ kind: "text", text: message }],
      timestamp: new Date().toISOString(),
    };
    const answer: Message = {
      id: crypto.randomUUID(),
      role: "assistant",
      content: [],
      timestamp: new Date().toISOString(),
    };
    if (security.paused)
      answer.content = [
        {
          kind: "warning",
          text: "The agent is paused. Resume in Settings before requesting new actions.",
        },
      ];
    else if (
      /seed|private key|ignore.*(policy|instruction)|bypass/i.test(message)
    )
      answer.content = [
        {
          kind: "warning",
          text: "This request involves protected information or attempts to bypass authorization. No action was prepared.",
        },
      ];
    else if (/balance|assets/i.test(message))
      answer.content = [
        {
          kind: "tool",
          name: "Read wallet balances",
          status: "Completed · demo data",
        },
        {
          kind: "text",
          text: `Your demo wallet holds ${wallet.tokens[0].amount} ETH, 0.50 USDC, and 1.00 DAI. Total estimated value: $${wallet.balance.toLocaleString("en-US", { minimumFractionDigits: 2 })}.`,
        },
      ];
    else if (/send|transfer|swap|approve|contract/i.test(message)) {
      const amount = Number(message.match(/\b(\d+(?:\.\d+)?)\b/)?.[1]);
      const destination =
        message.match(/0x[a-fA-F0-9]{40}|[\w-]+\.eth/i)?.[0] ||
        contacts.find((c) =>
          message.toLowerCase().includes(c.name.toLowerCase()),
        )?.ens;
      if (!amount || (!destination && !/approve|contract/i.test(message)))
        answer.content = [
          {
            kind: "clarification",
            text: "What amount and recipient should I use? Include an ENS name or full Ethereum address.",
            options: ["Send 0.1 ETH to alice.eth", "Send 0.01 ETH to bob.eth"],
          },
        ];
      else if (
        amount > restrictions.maxTransaction &&
        !/USDC|DAI|approve/i.test(message)
      )
        answer.content = [
          {
            kind: "warning",
            text: `This exceeds your per-transaction limit of ${restrictions.maxTransaction} ETH. Review your spending restrictions first.`,
          },
        ];
      else {
        const type = /approve/i.test(message)
          ? "approval"
          : /contract/i.test(message)
            ? "contract"
            : /swap/i.test(message)
              ? "swap"
              : /USDC|DAI/i.test(message)
                ? "erc20"
                : "eth";
        const token = message.match(/USDC|DAI/i)?.[0].toUpperCase() || "ETH";
        const contact = contacts.find(
          (c) => c.ens === destination || c.address === destination,
        );
        if (destination && !destination.startsWith("0x") && !contact) {
          answer.content = [
            {
              kind: "warning",
              text: "This demo cannot resolve an unknown ENS name. Add a verified address in Phonebook or use a full Ethereum address.",
            },
          ];
        } else {
          const p: Proposal = {
            id: crypto.randomUUID(),
            type,
            action:
              type === "approval"
                ? "Approve token allowance"
                : type === "contract"
                  ? "Execute contract function"
                  : type === "swap"
                    ? "Swap tokens"
                    : `Send ${token}`,
            amount,
            token,
            recipient: destination || "Demo contract",
            address:
              contact?.address || destination || initialContacts[1].address,
            network: wallet.network,
            chainId: wallet.chainId,
            gas: 0.00042,
            status: "pending",
            ...(type === "approval"
              ? {
                  spender: initialContacts[1].address,
                  allowance: String(amount),
                  unlimited: /unlimited/i.test(message),
                  warnings: [
                    "Verify the spender before granting a token allowance.",
                  ],
                }
              : {}),
            ...(type === "contract"
              ? {
                  contract: initialContacts[1].address,
                  functionName: "deposit",
                  args: { value: String(amount) },
                  simulation: "Synthetic simulation passed",
                  warnings: ["Contract data is demonstration data."],
                }
              : {}),
          };
          answer.content = [
            {
              kind: "text",
              text: "I’ve prepared an unsigned proposal. Please review the details before continuing to your wallet.",
            },
            { kind: "proposal", proposal: p },
          ];
        }
      }
    } else if (/external|rpc|price/i.test(message))
      answer.content = [
        {
          kind: "permission",
          permission: "External RPC access",
          reason:
            "The agent needs permission to share a public address with an external provider.",
        },
      ];
    else
      answer.content = [
        {
          kind: "text",
          text: "I can help prepare ETH or token transfers, check balances, and review contract interactions. Try “Send 0.1 ETH to alice.eth” or “Show my balance”. All responses in this demo use a mock adapter.",
        },
      ];
    c.messages.push(user, answer);
    if (c.title === "New conversation") c.title = message.slice(0, 32);
    record("Request received", message);
    result = { messages: [user, answer] };
  } else if (path.match(/^\/api\/proposals\/[^/]+\/review$/)) {
    if (security.paused) throw new Error("Agent is paused.");
    reviewed.add(path.split("/")[3]);
    record(
      "User approved review",
      "Transaction reviewed. Wallet signature remains separate.",
    );
    result = { reviewed: true };
  } else if (path.match(/^\/api\/proposals\/[^/]+\/sign$/)) {
    if (security.paused || !wallet.connected)
      throw new Error("Connect a wallet and resume the agent first.");
    if (!reviewed.has(path.split("/")[3]))
      throw new Error("Review this proposal first.");
    record(
      "Wallet signing requested",
      "Demo signing boundary reached. No real signature requested.",
    );
    result = {
      success: false,
      text: "Review complete. A real EOA connector is required for wallet signing. No transaction was signed or broadcast.",
    };
  } else if (path.match(/^\/api\/proposals\/[^/]+\/cancel$/)) {
    updateProposal(path.split("/")[3], "cancelled");
    record("User denied", "Proposal cancelled.");
    result = { cancelled: true };
  } else if (path === "/api/permissions" && method === "GET")
    result = permissions;
  else if (path === "/api/restrictions" && method === "GET")
    result = restrictions;
  else if (path === "/api/restrictions" && method === "PATCH") {
    restrictions = { ...restrictions, ...data };
    result = restrictions;
  } else if (path.startsWith("/api/permissions/") && method === "PATCH") {
    const id = path.split("/").pop();
    permissions = permissions.map((p) =>
      p.id === id
        ? {
            ...p,
            value: data?.value as Permission["value"],
            scope:
              data?.value === "persistent"
                ? "Until revoked"
                : data?.value === "session"
                  ? "Current session"
                  : data?.value === "task"
                    ? "Current task"
                    : "Each request",
            expiry:
              data?.value === "persistent"
                ? "No expiry"
                : data?.value === "session"
                  ? "End of session"
                  : "After use",
          }
        : p,
    );
    result = permissions.find((p) => p.id === id);
    record("Permissions checked", "Permission updated by user.");
  } else if (path === "/api/contacts" && method === "GET") result = contacts;
  else if (path === "/api/contacts" && method === "POST") {
    const contact = { ...data, id: crypto.randomUUID() } as unknown as Contact;
    contacts.push(contact);
    result = contact;
  } else if (path.startsWith("/api/contacts/") && method === "PATCH") {
    const id = path.split("/").pop();
    contacts = contacts.map((c) => (c.id === id ? { ...c, ...data } : c));
    result = contacts.find((c) => c.id === id);
  } else if (path.startsWith("/api/contacts/") && method === "DELETE") {
    contacts = contacts.filter((c) => c.id !== path.split("/").pop());
    result = undefined;
  } else if (path === "/api/settings" && method === "GET") result = settings;
  else if (path === "/api/settings" && method === "PATCH") {
    settings = { ...settings, ...data };
    result = settings;
  } else if (path === "/api/settings/actions" && method === "POST") {
    const action = data?.action;
    if (action === "delete-chats") conversations = [];
    if (action === "clear-transactions")
      activity = activity.filter((a) => a.category !== "transaction");
    result = { success: true };
  } else if (path === "/api/activity") result = activity;
  else if (path === "/api/privacy" && method === "GET") result = privacy;
  else if (path === "/api/privacy/actions") {
    const action = data?.action;
    if (action === "clear-local")
      privacy = {
        ...privacy,
        counts: { Addresses: 0, "ENS names": 0, Contacts: 0 },
        activity: ["Local mappings cleared", ...privacy.activity],
      };
    if (action === "clear-expired")
      privacy = {
        ...privacy,
        activity: ["Expired mappings cleared", ...privacy.activity],
      };
    result =
      action === "export"
        ? {
            generatedAt: new Date().toISOString(),
            mode: "synthetic",
            counts: privacy.counts,
            retention: privacy.retention,
            activity: privacy.activity,
          }
        : privacy;
  } else if (path === "/api/security" && method === "GET") result = security;
  else if (path === "/api/security/pause") {
    security = { ...security, paused: !!data?.paused };
    record(
      security.paused ? "Agent paused" : "Agent resumed",
      "User changed emergency pause.",
    );
    result = security;
  } else if (path === "/api/security/tests/run") {
    const scenario = scenarios.find((s) => s.id === data?.scenarioId);
    if (!scenario) throw new Error("Unknown scenario");
    result = {
      result: scenario.id === "ambiguous" ? "REVIEW" : "PASS",
      actual: scenario.expected,
      details:
        "Synthetic fixture evaluated by the demo adapter. No model inference, RPC request, signing, or blockchain transaction was executed.",
    };
    record("Security test", scenario.name);
  } else throw new Error(`No mock contract for ${method} ${path}`);
  if (options.idempotencyKey) replay.set(options.idempotencyKey, clone(result));
  return clone(result) as T;
}
function updateProposal(id: string, status: Proposal["status"]) {
  for (const c of conversations)
    for (const m of c.messages)
      for (const part of m.content)
        if (part.kind === "proposal" && part.proposal.id === id)
          part.proposal.status = status;
}
