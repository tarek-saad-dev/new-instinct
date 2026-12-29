/**
 * Wire one agent process from env + state. This is the only place that decides
 * which optional pieces exist (Inkbox, computer, apps, network) based on what is
 * configured. Everything it builds is returned so main.ts, the smoke test and
 * embedders can drive it the same way.
 */
import { resolve } from "node:path";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  AgentRuntime,
  A2AStore,
  ApprovalStore,
  AuditLog,
  ContactStore,
  MemoryStore,
  PolicyEngine,
  Scheduler,
  StateDir,
  ToolRegistry,
  coreTools,
  ensurePersona,
  loadConfig,
  ownerClaimStatus,
  syncInstructions,
  loadPolicy,
  resolveDataDir,
  resolveModel,
} from "@open-instinct/core";
import type { InboundMessage, InstinctConfig, Outbox, Principal, RegisteredTool } from "@open-instinct/core";
import { CALL_ORIGINATIONS, DurableInbox, InkboxA2A, InkboxChannel, InkboxInboundHydrator, InkboxProvisioner, handleCallEnded, messagingTools, sendFileTool, voiceInstructions } from "@open-instinct/inkbox";
import type { CallEndedEvent, CallOrigination } from "@open-instinct/inkbox";
import { WhatsAppChannel } from "@open-instinct/whatsapp";
import { Phone, SelfHostedDesktop, computerGuidance, detectComputer, phoneGuidance } from "@open-instinct/computer";
import type { ComputerBackend } from "@open-instinct/computer";
import { ComposioApps, DEFAULT_TOOLKITS, OPENAI_COMPLETIONS_TOOL_LIMIT, appsGuidance, appsTools, composioModeFor } from "@open-instinct/apps";
import { ampleTools, type AmpleCredentials } from "@open-instinct/ample";
import { AtomicMailBackend, atomicMailGuidance } from "@open-instinct/atomicmail";
import { contextTools } from "@open-instinct/context";
import { keenableTools } from "@open-instinct/keenable";
import { networkTools } from "@open-instinct/network";
import { ChatAwareOutbox, ConsoleOutbox, type ChatReplyBuffer } from "./console-outbox.js";
import { fileTools, resolveInsideWorkspace } from "./file-tools.js";
import { describeDataPart, promptExtraFor } from "./hooks.js";
import { appsNotConfiguredTool, setupSummaryFor } from "./setup-summary.js";
import { createScheduleSync, type ScheduleSync } from "./maritime-schedules.js";
import { loadPaymentsModule, paymentsEnv, type LinkWalletLike, type PaymentsModule } from "./payments.js";
import { createSkillCatalog, formatSkillsIndex, loadSkillTool, ownerSkillsDir, resolveSkillsDir, skillsFor } from "./skills.js";

/** How often the skill folders are re-read; an owner-installed skill shows up within this. */
const SKILLS_REFRESH_MS = 30_000;
import { ChannelRouter, whatsappEnabled } from "./whatsapp.js";
import { customKey, resolveAnyModel } from "./web/models.js";
import type { HubModel } from "./web/provider-hub.js";
import { withTextModels } from "./web/text-agent.js";
import { withToolScoping } from "./web/tool-scoping.js";
import { siteVerifierTools } from "./web/site-verifier.js";
import { createWebApp, ownerPolicyForWeb, webGuidance, type WebApp } from "./web/app.js";
import { taskIdOf } from "./web/tasks.js";
import { pcGuidance } from "./web/pc.js";
import { SettingsStore } from "./web/settings.js";

export interface BootOptions {
  streamFn?: StreamFn;
  model?: Model<any>;
  outbox?: Outbox;
  logger?: (m: string) => void;
  skillsDir?: string;
  /** Override for tests. Default: real fetch. */
  fetchImpl?: typeof fetch;
  /** Override for tests: the payments module to wire instead of importing @open-instinct/payments. */
  payments?: PaymentsModule;
}

export interface BootResult {
  runtime: AgentRuntime;
  state: StateDir;
  config: InstinctConfig;
  scheduler: Scheduler;
  outbox: Outbox;
  close(): Promise<void>;
  computerKind?: string;
  apps?: ComposioApps;
  /** Toolkits Composio reports as connected at boot, for the status page. */
  appsConnected?: string[];
  startedAt: number;
  modelSpec: string;
  /** Finished chat replies waiting for the next /chat on their conversation. */
  chatBuffer: ChatReplyBuffer;
  /** Set when LINK_CLIENT_ID, LINK_CLIENT_SECRET and STRIPE_PUBLISHABLE_KEY are present and the package is installed. */
  wallet?: LinkWalletLike;
  /** Complete compact Inkbox events before handing them to the runtime. */
  hydrateInbound?: (message: InboundMessage) => Promise<InboundMessage>;
  /** Set with Inkbox: text the owner the outcome of a finished phone call. */
  onCallEnded?: (event: CallEndedEvent) => Promise<void>;
  /** The dashboard, when INSTINCT_WEB=1. */
  web?: WebApp;
}

export const DEFAULT_MARITIME_MCP_URL = "https://mcp.maritime.sh";

export async function boot(baseEnv: NodeJS.ProcessEnv, opts: BootOptions = {}): Promise<BootResult> {
  const log = opts.logger ?? ((m: string) => console.log(`[instinct] ${m}`));
  const startedAt = Date.now();

  const state = new StateDir(resolveDataDir(baseEnv));
  state.ensure();
  // With the dashboard on, the owner's saved keys and model win over the environment.
  const settings = baseEnv.INSTINCT_WEB === "1" ? new SettingsStore(state, Number(baseEnv.INSTINCT_DAILY_BUDGET_USD) || undefined) : undefined;
  const env = settings ? settings.overlay(baseEnv) : baseEnv;
  const config = loadConfig(state, env);
  if (config.owner.claimOnFirstContact && config.owner.phones.length === 0) {
    const claim = ownerClaimStatus(config);
    log(claim.enabled
      ? `owner claim open: the first 1:1 iMessage/SMS carrying the one-time code becomes the owner${config.owner.claimExpiresAt ? ` (until ${config.owner.claimExpiresAt})` : ""}`
      : `WARNING: owner claim is disabled: ${claim.reason}. Nobody can claim this agent until a valid code is set`);
  }
  // PERSONA.md is the owner's file; INSTINCT_PERSONA seeds it on first boot only.
  if (ensurePersona(state, env.INSTINCT_PERSONA)) log(`wrote ${state.path("PERSONA.md")}${env.INSTINCT_PERSONA?.trim() ? " from INSTINCT_PERSONA" : " (default persona)"}`);
  // AGENTS.md is the owner's standing-instructions file. INSTINCT_INSTRUCTIONS seeds it, and a changed seed
  // replaces it as long as the owner never edited the file; an edited file is theirs.
  const instructions = syncInstructions(state, env.INSTINCT_INSTRUCTIONS);
  if (instructions === "created" || instructions === "updated") log(`${instructions} ${state.path("AGENTS.md")} from INSTINCT_INSTRUCTIONS`);

  const audit = new AuditLog(state);
  const policy = new PolicyEngine(settings ? ownerPolicyForWeb(loadPolicy(state)) : loadPolicy(state), {
    spentTodayUsd: () => audit.spentTodayUsd(config.owner.timezone),
  });
  const approvals = new ApprovalStore(state);
  const scheduler = new Scheduler(state);
  const contacts = new ContactStore(state, { warn: log });
  const memory = new MemoryStore(state);
  const a2aStore = new A2AStore(state);

  const cachedHub = settings ? state.readJson<HubModel[]>("ai-providers.json", []) : [];
  const model = opts.model ?? (settings ? resolveAnyModel(config.model.primary, settings.get().custom, env, cachedHub) : resolveModel(config.model.primary, env));
  const modelSpec = `${model.provider}/${model.id}`;

  const inkbox = inkboxSettings(env, config);
  const a2a = inkbox ? new InkboxA2A({
    apiKey: inkbox.apiKey,
    handle: inkbox.handle,
    ...(env.INKBOX_BASE_URL ? { baseUrl: env.INKBOX_BASE_URL } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  }) : undefined;
  const externalUserId = inkbox?.handle ?? config.agent.handle ?? "owner";

  // Outbox: Inkbox when configured, else console. A caller-supplied outbox wins (tests).
  // Whatever the transport, `chat` replies are buffered for the HTTP layer: that channel
  // is the dashboard or CLI waiting on a response, not a wire Inkbox can deliver on.
  let channel: InkboxChannel | undefined;
  let outbox: Outbox;
  let chatBuffer: ChatReplyBuffer;
  if (opts.outbox) {
    if (opts.outbox instanceof InkboxChannel) channel = opts.outbox;
    const wrapped = new ChatAwareOutbox(opts.outbox);
    outbox = wrapped;
    chatBuffer = wrapped.chat;
  } else if (inkbox) {
    channel = new InkboxChannel({
      apiKey: inkbox.apiKey,
      handle: inkbox.handle,
      identityId: inkbox.identityId,
      ...(env.INKBOX_BASE_URL ? { baseUrl: env.INKBOX_BASE_URL } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    const wrapped = new ChatAwareOutbox(channel);
    outbox = wrapped;
    chatBuffer = wrapped.chat;
  } else {
    const console_ = new ConsoleOutbox({ logger: log });
    outbox = console_;
    chatBuffer = console_.chat;
    log("Inkbox not configured: replies go to the console outbox");
  }

  // WhatsApp: the agent's own account as a linked device. Replies on the whatsapp channel go
  // through it; everything else keeps the transport above. It starts once the runtime exists.
  let whatsappInbox: DurableInbox<InboundMessage> | undefined;
  const whatsapp = whatsappEnabled(env)
    ? new WhatsAppChannel({
        authDir: state.path("secrets", "whatsapp"),
        mediaDir: state.path("workspace", "inbound"),
        ...(env.WHATSAPP_PHONE?.trim() ? { phone: env.WHATSAPP_PHONE.trim() } : {}),
        onInbound: (message) => void whatsappInbox?.enqueue(message.id, message),
        logger: log,
      })
    : undefined;
  if (whatsapp) outbox = new ChannelRouter(outbox, { whatsapp });

  const registry = new ToolRegistry();
  const promptSections: string[] = [];

  registry.registerMany(
    coreTools({
      memory,
      scheduler,
      approvals,
      audit,
      config,
      outbox,
      workspaceDir: state.path("workspace"),
      onApprovalSettled: (approval, approved) => runtime.afterApproval(approval, approved),
      // Image generation rides on an OpenAI-compatible key: a dedicated IMAGE_API_KEY, else the model key
      // (an OpenAI-compatible proxy that forwards /images/generations works too). The shell never sees either.
      ...(env.IMAGE_API_KEY || env.OPENAI_API_KEY
        ? {
            images: {
              apiKey: (env.IMAGE_API_KEY || env.OPENAI_API_KEY) as string,
              ...(env.IMAGE_BASE_URL || env.OPENAI_BASE_URL ? { baseUrl: env.IMAGE_BASE_URL || env.OPENAI_BASE_URL } : {}),
              ...(env.IMAGE_MODEL ? { model: env.IMAGE_MODEL } : {}),
            },
          }
        : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(env.BRAVE_SEARCH_API_KEY ? { searchApiKey: env.BRAVE_SEARCH_API_KEY } : {}),
      // Opt-in: YDC_API_KEY, or YOU_SEARCH=1 for the keyless tier. Unset keeps Brave or DuckDuckGo.
      ...(env.YDC_API_KEY || env.YOU_SEARCH === "1" ? { youSearch: env.YDC_API_KEY ? { apiKey: env.YDC_API_KEY } : {} } : {}),
    }),
  );

  if (env.CONTEXT_DEV_API_KEY) {
    registry.registerMany(
      contextTools({
        apiKey: env.CONTEXT_DEV_API_KEY,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      }),
    );
  }

  // Keenable works without a key, so it needs its own switch; a key also turns it on.
  // The switch takes what the gateway takes (1, true, yes): `instinct deploy` forwards it as written.
  if (/^(1|true|yes)$/i.test(env.KEENABLE_SEARCH?.trim() ?? "") || env.KEENABLE_API_KEY) {
    registry.registerMany(
      keenableTools({
        ...(env.KEENABLE_API_KEY ? { apiKey: env.KEENABLE_API_KEY } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      }),
    );
  }

  // Messaging needs Inkbox. send_file does not: without a wire it still hands files
  // to the dashboard chat, which is how `instinct chat` and the smoke test get them.
  const callOrigination = callOriginationFrom(env);
  if (channel) registry.registerMany(messagingTools({ channel, contacts, config, dataDir: state.root, ...(callOrigination ? { callOrigination } : {}) }));
  else registry.register(sendFileTool({ contacts, config, dataDir: state.root }));
  // Voice AI speaks as the owner's assistant. Only a chosen voice (INKBOX_VOICE or config.json agent.voice)
  // triggers the write: the config is a full replace on Inkbox, and an unset voice keeps the org default.
  const voice = env.INKBOX_VOICE?.trim() || config.agent.voice?.trim();
  if (channel && voice) {
    const ch = channel;
    const set = await safely(log, "phone voice", async () => {
      await ch.setVoiceConfig({ voice, instructions: voiceInstructions(config.owner.name) });
      return true;
    });
    if (set) log(`phone voice: ${voice}`);
  }
  const hydrator = channel ? new InkboxInboundHydrator({
    channel,
    mediaDir: state.path("workspace", "inbound"),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  }) : undefined;

  // A self-hosted desktop brings its own shell, in a container that holds no credentials.
  const desktop = env.INSTINCT_DESKTOP_URL
    ? new SelfHostedDesktop({ url: env.INSTINCT_DESKTOP_URL, ...(env.INSTINCT_DESKTOP_TOKEN ? { token: env.INSTINCT_DESKTOP_TOKEN } : {}), onTakeover: (reason, key) => web?.onTakeover(reason, key) })
    : undefined;
  let web: WebApp | undefined;
  registry.registerMany(fileTools(state.path("workspace"), { env, bash: !settings && !desktop }));
  if (desktop) {
    registry.registerMany(desktop.tools());
    promptSections.push(computerGuidance());
    log(`computer: self-hosted desktop at ${desktop.client.url}`);
  }

  // Web app deploys through Ample: with the deployer's credential, or with an
  // account this agent signs up for itself on the first deploy (AMPLE_SIGNUP=1),
  // which is how every person behind a shared gateway gets an account of their own.
  const ample = ampleCredentials(env);
  const ampleSignup = !ample && env.AMPLE_SIGNUP === "1";
  if (ample || ampleSignup) {
    const workspace = state.path("workspace");
    const ownerEmail = config.owner.emails[0];
    registry.registerMany(
      ampleTools({
        ...(ample
          ? { credentials: ample }
          : {
              signup: {
                file: state.path("secrets", "ample.json"),
                name: `open-instinct-${config.agent.handle ?? "agent"}`,
                ...(ownerEmail ? { ownerEmail } : {}),
              },
            }),
        workspaceDir: workspace,
        resolvePath: (requested) => resolveInsideWorkspace(workspace, requested),
        env,
        ...(env.AMPLE_API_URL ? { apiUrl: env.AMPLE_API_URL } : {}),
        ...(env.AMPLE_BIN ? { bin: env.AMPLE_BIN } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      }),
    );
    log(`ample: web app deploys on (${ample ? "shared credential" : "own account on first deploy"})`);
  }

  const phone = settings && env.INSTINCT_PHONE_URL && env.INSTINCT_PHONE_TOKEN
    ? new Phone({ url: env.INSTINCT_PHONE_URL, token: env.INSTINCT_PHONE_TOKEN, onTakeover: (reason, key) => web?.onPhoneTakeover(reason, key) })
    : undefined;
  if (phone) {
    registry.registerMany(phone.tools());
    promptSections.push(phoneGuidance());
    log("phone: service configured");
  }

  // Computer: in-VM desktopd, hosted Maritime Computers MCP, or nothing.
  const computer = desktop ? undefined : await safely(log, "computer", () =>
    detectComputer({
      mode: config.computer.mode,
      desktopdUrl: config.computer.desktopdUrl,
      maritimeMcpUrl: config.computer.maritimeMcpUrl ?? env.MARITIME_COMPUTERS_MCP_URL ?? DEFAULT_MARITIME_MCP_URL,
      maritimeApiKey: env.MARITIME_API_KEY,
      externalUserId,
      // Maritime starts the desktop stack in the background; desktopd may still be coming up.
      expectDesktopd: env.MARITIME_DESKTOP === "1",
      ...(env.MARITIME_AGENT_ID ? { agentId: env.MARITIME_AGENT_ID } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      logger: log,
    }),
  );
  if (computer) {
    const tools = await safely(log, "computer tools", () => computer.tools());
    if (tools && tools.length > 0) {
      registry.registerMany(tools);
      promptSections.push(computerGuidance());
      log(`computer: ${computer.describe()}`);
    }
  }

  // Apps through Composio, when the deployer gave us a key. The key is the switch:
  // config.apps.enabled only records that a toolkit list was seeded. A list of
  // `all` (or `*`) drops the allowlist so any app can be connected by name.
  let apps: ComposioApps | undefined;
  let appsConnected: string[] | undefined;
  if (env.COMPOSIO_API_KEY) {
    const toolkits = config.apps.toolkits.length > 0 ? config.apps.toolkits : DEFAULT_TOOLKITS;
    // Direct mode lists one tool per app action; router mode lists Composio's meta tools only.
    // OpenAI-style chat completions (the Maritime LLM proxy) cap a request at 128 tools.
    const { mode, reason } = composioModeFor(env, model.api);
    const composio = new ComposioApps({ apiKey: env.COMPOSIO_API_KEY, userId: externalUserId, toolkits, mode, state, logger: log });
    log(`apps: composio ${composio.mode} mode (${composio.allToolkits ? "all toolkits always use router" : reason})`);
    const connected = await safely(log, "apps", async () => {
      await composio.connect();
      const tools = await composio.tools();
      const status = await composio.connectedToolkits();
      return { tools, status };
    });
    if (connected) {
      apps = composio;
      registry.registerMany(connected.tools);
      registry.registerMany(appsTools({ apps: composio }));
      const on = connected.status.filter((s: ToolkitStatus) => s.connected).map((s: ToolkitStatus) => s.slug);
      const missing = connected.status.filter((s: ToolkitStatus) => !s.connected).map((s: ToolkitStatus) => s.slug);
      appsConnected = on;
      promptSections.push(appsGuidance(on, missing, { anyApp: composio.allToolkits, unavailable: composio.unavailableToolkits }));
      log(`apps: ${connected.tools.length} tools${composio.allToolkits ? " (any app by name)" : ""}, connected: ${on.join(", ") || "none"}`);
    }
  }
  // Atomic Mail: an inbox of the agent's own, when the deployer gave us a key. The key is
  // the switch. With it unset nothing here runs and nothing else changes.
  let mailbox: AtomicMailBackend | undefined;
  if (env.ATOMIC_MAIL_API_KEY) {
    const backend = new AtomicMailBackend({
      apiKey: env.ATOMIC_MAIL_API_KEY,
      ...(env.ATOMIC_MAIL_MCP_URL ? { url: env.ATOMIC_MAIL_MCP_URL } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      logger: log,
    });
    const connected = await safely(log, "atomicmail", async () => ({ tools: await backend.tools(), address: await backend.address() }));
    if (connected && connected.tools.length > 0) {
      mailbox = backend;
      registry.registerMany(connected.tools);
      promptSections.push(atomicMailGuidance(connected.address));
      log(`atomicmail: ${connected.tools.length} tools${connected.address ? ` (${connected.address})` : ""}`);
    }
  }
  // No Composio key: the model still gets an apps_connect tool, so "connect my Gmail"
  // produces one precise sentence about what to set up instead of an invented screen.
  if (!apps) registry.register(appsNotConfiguredTool());

  // Trusted network: contacts, tiers, grants, A2A.
  registry.registerMany(
    networkTools({
      contacts,
      policy,
      config,
      audit,
      outbox,
      a2aStore,
      ...(a2a ? { a2a } : {}),
      ...(env.INKBOX_ADMIN_API_KEY
        ? {
            provisioner: new InkboxProvisioner({
              adminApiKey: env.INKBOX_ADMIN_API_KEY,
              ...(env.INKBOX_BASE_URL ? { baseUrl: env.INKBOX_BASE_URL } : {}),
              ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
            }),
          }
        : {}),
    }),
  );

  // Payments: a Stripe Link agent wallet, when the Link OAuth client and Stripe key are set.
  let wallet: LinkWalletLike | undefined;
  const payments = paymentsEnv(env);
  if (payments) {
    const mod = opts.payments ?? (await loadPaymentsModule());
    if (!mod) {
      log("payments: LINK_* set but @open-instinct/payments is not installed; skipping");
    } else {
      const built = await safely(log, "payments", () => {
        const w = new mod.LinkWallet({
          state,
          clientId: payments.clientId,
          clientSecret: payments.clientSecret,
          publishableKey: payments.publishableKey,
          redirectUri: payments.redirectUri,
          ...(config.agent.handle ? { statePrefix: config.agent.handle } : {}),
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        });
        return { wallet: w, tools: mod.paymentsTools({ wallet: w, outbox, config, audit, state }) };
      });
      if (built) {
        wallet = built.wallet;
        registry.registerMany(built.tools);
        log(`payments: Link wallet ${wallet.isConnected() ? "connected" : "not connected yet"}, callback ${payments.redirectUri}`);
      }
    }
  }

  const skillsDir = resolveSkillsDir({ explicit: opts.skillsDir, env, packageUrl: import.meta.url });
  // The image's skills/ first, then the owner's <data>/skills. Skills are re-read every 30 s, so one
  // installed there after boot (a git clone, a SKILL.md the agent wrote) is in the index and loadable
  // by name on the next message. Built-ins win a name clash, and an owner skill is private (only the
  // owner sees or loads it) unless its frontmatter says `visibility: public`.
  const ownerDir = ownerSkillsDir(state.root);
  const skillCatalog = createSkillCatalog({
    builtinDirs: skillsDir && resolve(skillsDir) !== resolve(ownerDir) ? skillsDir : undefined,
    ownerDir,
    log,
    refreshMs: SKILLS_REFRESH_MS,
  });
  skillCatalog.list();
  // Registered even with no skill yet, and even when every skill is hidden: those load by name.
  registry.register(loadSkillTool(skillCatalog.list));
  if (settings) promptSections.push(webGuidance(), pcGuidance());
  const staticSections = promptSections.join("\n\n");
  // Built per conversation, so each principal's index lists only the skills they may load.
  const skillsPrompt = (principal: Principal) => {
    const parts = [staticSections, formatSkillsIndex(skillsFor(skillCatalog.list(), principal))].filter((p): p is string => Boolean(p && p.trim()));
    return parts.length > 0 ? parts.join("\n\n") : undefined;
  };

  const callModel = withTextModels(opts.streamFn ?? (streamSimple as StreamFn));
  const keyFor = (provider: string): string | undefined => (settings && customKey(provider, settings.get().custom, settings.overlay(baseEnv))) || apiKeyFor(provider, settings ? settings.overlay(baseEnv) : env);
  // eslint-disable-next-line prefer-const
  let runtime: AgentRuntime;
  if (settings) {
    web = createWebApp({ env, state, config, settings, approvals, audit, scheduler, registry, desktop, phone, runtime: () => runtime, modelSpec, memory, log, streamFn: callModel, apiKeyFor: keyFor,
      sendTeamReply: whatsapp ? (to,text) => whatsapp.send({channel:"whatsapp",to,text}) : undefined });
    registry.registerMany(web.tasks.tools());
    registry.registerMany(web.vault.tools());
    registry.registerMany(siteVerifierTools({ ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) }));
    registry.registerMany(web.pc.tools());
    registry.registerMany(web.chatgpt.tools((p) => resolveInsideWorkspace(state.path("workspace"), p)));
    // Approvals are answered with the dashboard's buttons, never by the model reading a message.
    registry.unregister("approval_settle");
  }
  runtime = new AgentRuntime({
    state,
    config,
    policy,
    approvals,
    audit,
    scheduler,
    contacts,
    memory,
    registry,
    model,
    outbox,
    a2aStore,
    ...(a2a ? { loadA2ATask: (taskId: string) => a2a.getTask(taskId) } : {}),
    skillsPrompt,
    streamFn: web ? withToolScoping(web.profiler.wrapStreamFn(web.budget.wrap(callModel), web.llmLiveHooks)) : opts.streamFn ?? (streamSimple as StreamFn),
    ...(web
      ? {
          onOwnerMessage: web.onOwnerMessage,
          onChatReply: web.onChatReply,
          waitForOwner: web.waitForOwner,
          modelFor: web.modelFor,
          autoApprove: web.autoApprove,
          refuseTool: web.refuseTool,
          afterTool: async (...a: Parameters<typeof web.brain.after>) => {
            const [key, tool, args, isError, content] = a;
            const tid = taskIdOf(key);
            const biz = (tid ? web!.tasks.get(tid)?.businessId : undefined) || "default";
            const summaryText = Array.isArray(content)
              ? (content as Array<Record<string, any>>)
                  .filter((c) => c?.type === "text" && typeof c.text === "string")
                  .map((c) => c.text)
                  .join(" ")
                  .slice(0, 200)
              : "";
            const inFlightKey = web!.inFlightLedgerKeys.get(`${key}::${tool}`);
            if (inFlightKey) {
              web!.inFlightLedgerKeys.delete(`${key}::${tool}`);
              web!.ledger.completeAction(inFlightKey, {
                ok: !isError,
                resultSummary: summaryText,
                ...(isError ? { errorText: summaryText || "tool_error" } : {}),
              });
            } else {
              web!.ledger.recordCompletedTool({
                ...(tid ? { taskId: tid } : {}),
                businessId: biz,
                toolName: tool,
                args,
                isError,
                resultSummary: summaryText,
              });
            }
            if (tid) {
              web!.tasks.noteFirstAction(tid);
              if (!isError && tool !== "task_finish") {
                web!.tasks.recordCheckpoint(tid, tool, undefined, {
                  tool,
                  ok: true,
                  ...(inFlightKey ? { idempotencyKey: inFlightKey } : {}),
                  resultPreview: summaryText.slice(0, 120),
                });
              }
            }
            web!.recordGoalTool(key, tool, args, summaryText, isError);
            const guardHint = web!.loopGuard.inspectAfterTool(key, tool, args, isError, content);
            web!.live.finishTool(key, tool, args, isError, summaryText);
            if (guardHint) {
              web!.live.addStep(key, {
                kind: "guard",
                status: "error",
                title: "حماية ضد التكرار (LoopGuard)",
                detail: guardHint.slice(0, 140),
                durationMs: 0,
              });
            }
            const brainHint = await web!.brain.after(...a);
            return [guardHint, brainHint].filter(Boolean).join("\n\n") || undefined;
          },
        }
      : {}),
    getApiKey: keyFor,
    // Core cannot import the network package; the server bridges OIP and the network guidance.
    describeData: describeDataPart,
    promptExtra: (principal, channel, key) => [...promptExtraFor(principal, channel), ...(web && principal.tier === "owner" ? [...[web.brain.section(key), web.goalContractGuidance(key)].filter((p): p is string => Boolean(p)), web.identityGuidance(key), web.whereToWork(key), web.authGuidance(), web.modelGuidance(), ...web.autoGuidance()] : [])],
    setupSummary: () =>
      setupSummaryFor({
        inkbox: inkbox ? { handle: inkbox.handle } : undefined,
        computerKind: desktop ? "desktopd" : computer?.kind,
        apps: apps ? { connected: appsConnected ?? [], anyApp: apps.allToolkits, toolkits: apps.toolkitSlugs } : undefined,
        wallet: wallet ? { connected: wallet.isConnected() } : undefined,
      }),
    ...(env.INSTINCT_REPLY_BUDGET_MS ? { replyBudgetMs: Number(env.INSTINCT_REPLY_BUDGET_MS) } : {}),
  });

  const stopScheduler = scheduler.start((entry) => runtime.runScheduled(entry));

  if (whatsapp) {
    // Persisted before handling, like Inkbox webhooks, so a restart mid-reply does not lose a message.
    whatsappInbox = new DurableInbox<InboundMessage>({
      file: state.path("whatsapp-inbox.json"),
      handle: async (message) => {
        if (web?.company.inbound(message.from,message.id,message.text)) return;
        await runtime.handleInbound(message, { waitForCompletion: true });
      },
      onError: (id, status) => log(`WhatsApp message ${id}: ${status}`),
    });
    // Without start() the inbox persists every message and never hands one to the runtime.
    // Starting it also picks up messages saved before a restart.
    whatsappInbox.start();
    await safely(log, "whatsapp", () => whatsapp.start());
  }

  let sync: ScheduleSync | undefined;
  if (env.MARITIME_BACKEND_URL && env.MARITIME_INTERNAL_TOKEN && env.MARITIME_AGENT_ID) {
    sync = createScheduleSync({
      backendUrl: env.MARITIME_BACKEND_URL,
      token: env.MARITIME_INTERNAL_TOKEN,
      agentId: env.MARITIME_AGENT_ID,
      read: () => scheduler.toMaritimeSchedules(),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      logger: log,
    });
    await sync.push(true);
    sync.start();
  }

  await web?.start();

  const toolCount = registry.all().length;
  if (model.api === "openai-completions" && toolCount > OPENAI_COMPLETIONS_TOOL_LIMIT) {
    log(
      `warning: ${toolCount} tools registered, but ${modelSpec} accepts at most ${OPENAI_COMPLETIONS_TOOL_LIMIT} per request, ` +
        "so owner replies will fail. Set COMPOSIO_MODE=router or shorten COMPOSIO_TOOLKITS.",
    );
  }
  log(`agent "${config.agent.name}" ready: model ${modelSpec}, ${toolCount} tools, data ${state.root}`);

  return {
    runtime,
    state,
    config,
    scheduler,
    outbox,
    computerKind: desktop ? "desktopd" : computer?.kind,
    ...(web ? { web } : {}),
    apps,
    appsConnected,
    startedAt,
    get modelSpec() {
      return web?.model() ?? modelSpec;
    },
    chatBuffer,
    ...(wallet ? { wallet } : {}),
    ...(hydrator ? { hydrateInbound: (message: InboundMessage) => hydrator.hydrate(message) } : {}),
    ...(channel ? { onCallEnded: callReporter(channel, (text, key) => runtime.relayToOwner(text, key), log) } : {}),
    async close() {
      stopScheduler();
      await web?.close();
      await safely(log, "whatsapp close", async () => {
        await whatsapp?.stop();
        await whatsappInbox?.close();
      });
      sync?.stop();
      await safely(log, "computer close", () => computer?.close());
      await safely(log, "apps close", () => apps?.close());
      await safely(log, "atomicmail close", () => mailbox?.close());
    },
  };
}

interface ToolkitStatus {
  slug: string;
  connected: boolean;
}

/** Env variable per Pi provider id. Anything not listed falls back to <PROVIDER>_API_KEY. */
export const PROVIDER_KEY_ENV: Record<string, string[]> = {
  "anthropic": ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
  "openai": ["OPENAI_API_KEY"],
  "openai-compatible": ["OPENAI_API_KEY"],
  "openai-codex": ["OPENAI_API_KEY"],
  "google": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  "google-gemini-cli": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  "groq": ["GROQ_API_KEY"],
  "mistral": ["MISTRAL_API_KEY"],
  "xai": ["XAI_API_KEY"],
  "openrouter": ["OPENROUTER_API_KEY"],
  "deepseek": ["DEEPSEEK_API_KEY"],
  "moonshotai": ["MOONSHOT_API_KEY"],
  "cerebras": ["CEREBRAS_API_KEY"],
  "zai": ["ZAI_API_KEY"],
  "minimax": ["MINIMAX_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  "amazon-bedrock": ["AWS_BEARER_TOKEN_BEDROCK"],
};

/**
 * Provider key from the env the server was handed (not process.env, so tests and
 * embedders control it). Pi would read process.env itself; passing the key keeps
 * the lookup in one place and lets `instinct dev` and embedders inject keys.
 */
export function apiKeyFor(provider: string, env: NodeJS.ProcessEnv): string | undefined {
  const names = PROVIDER_KEY_ENV[provider] ?? [`${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** INKBOX_CALL_ORIGINATION, when it names a line Inkbox knows. Anything else is logged by the tool at boot. */
export function callOriginationFrom(env: NodeJS.ProcessEnv): CallOrigination | undefined {
  const raw = env.INKBOX_CALL_ORIGINATION?.trim().toLowerCase();
  if (!raw) return undefined;
  if ((CALL_ORIGINATIONS as readonly string[]).includes(raw)) return raw as CallOrigination;
  throw new Error(`INKBOX_CALL_ORIGINATION must be one of ${CALL_ORIGINATIONS.join(", ")}, not "${raw}"`);
}

/** The call.ended handler: fetch the transcript when the event has none, then one text to the owner. */
export function callReporter(
  channel: Pick<InkboxChannel, "callTranscript">,
  relay: (text: string, originKey: string) => Promise<boolean>,
  log: (m: string) => void,
): (event: CallEndedEvent) => Promise<void> {
  return async (event) => {
    await handleCallEnded(event, {
      fetchTranscript: (callId) => channel.callTranscript(callId),
      relayToOwner: (text) => relay(text, `system:call:${event.callId}`),
      logger: log,
    });
  };
}

interface InkboxSettings {
  apiKey: string;
  handle: string;
  identityId?: string;
}

function inkboxSettings(env: NodeJS.ProcessEnv, config: InstinctConfig): InkboxSettings | undefined {
  const apiKey = env.INKBOX_API_KEY;
  const handle = env.INKBOX_AGENT_HANDLE ?? config.agent.handle;
  if (!apiKey || !handle) return undefined;
  return { apiKey, handle, identityId: env.INKBOX_IDENTITY_ID };
}

/** An Ample agent credential (preferred: it never expires) or a plain token. */
export function ampleCredentials(env: NodeJS.ProcessEnv): AmpleCredentials | undefined {
  const clientId = env.AMPLE_CLIENT_ID?.trim();
  const clientSecret = env.AMPLE_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  const token = env.AMPLE_TOKEN?.trim();
  return token ? { token } : undefined;
}

/** Optional pieces must never stop the agent from booting. Log and go on. */
async function safely<T>(log: (m: string) => void, what: string, fn: () => Promise<T> | T | undefined): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    log(`${what} unavailable: ${(err as Error).message}`);
    return undefined;
  }
}

export type { RegisteredTool, ComputerBackend };
