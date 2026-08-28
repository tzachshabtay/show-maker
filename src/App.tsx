import { CheckCircle2, Clapperboard, Database, KeyRound, LockKeyhole, RefreshCw, ServerCog } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Modal } from "./components/ui";
import type { NavigationTarget } from "./domain/model";
import { LandingPage } from "./features/LandingPage";
import { ShowShell } from "./features/ShowShell";
import { useWorkspace } from "./state/workspace";
import { useProviderStatus } from "./state/providers";

function SettingsModal({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { status, loading, refresh } = useProviderStatus();
  const connections = status
    ? [status.providers.openai, status.providers.elevenlabs, status.providers.seedance]
    : [
        { label: "OpenAI", detail: "Images and creative assistance", model: "Checking…", available: false },
        { label: "ElevenLabs", detail: "Voices, dialog, music, and sound", model: "Checking…", available: false },
        { label: "Seedance", detail: "Scene video generation", model: "Checking…", available: false },
      ];
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="App settings"
      description="Provider credentials and storage are app-level—not tied to one show."
      width="large"
      footer={<Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button>}
    >
      <div className="settings-modal-grid">
        <section>
          <div className="settings-modal-heading"><KeyRound size={18} /><div><h3>Provider connections</h3><p>Credentials stay server-side in Show Maker's gitignored local .env file.</p></div></div>
          <div className="connection-list">
            {connections.map((connection) => (
              <div className={connection.available ? "connection-row is-ready" : "connection-row"} key={connection.label}>
                <span className="connection-row__icon"><ServerCog size={17} /></span>
                <div>
                  <strong>{connection.label}</strong>
                  <small>{connection.detail}</small>
                  <small className="connection-row__model">{connection.model}</small>
                </div>
                <Badge tone={connection.available ? "good" : connection.credentialDetected || loading ? "warn" : "neutral"}>
                  {connection.available
                    ? "Ready"
                    : loading
                      ? "Checking"
                      : connection.credentialDetected
                        ? "Key detected"
                        : "Not configured"}
                </Badge>
                <Button size="small" onClick={() => void refresh()} disabled={loading}>
                  <RefreshCw className={loading ? "spin" : undefined} size={13} /> Refresh
                </Button>
              </div>
            ))}
          </div>
          <div className="info-strip"><LockKeyhole size={15} /> {status?.credentialSource ?? "Local provider bridge"} supplies credentials server-side. API keys never enter browser JavaScript or project history.</div>
        </section>
        <section>
          <div className="settings-modal-heading"><Database size={18} /><div><h3>Storage</h3><p>Current preview storage and native destination.</p></div></div>
          <div className="storage-summary">
            <div><span>Structured project data</span><strong>IndexedDB</strong><Badge tone="good"><CheckCircle2 size={11} /> Active</Badge></div>
            <div><span>Uploaded preview media</span><strong>IndexedDB blobs</strong><Badge tone="good"><CheckCircle2 size={11} /> Active</Badge></div>
            <div>
              <span>Seedance reference staging</span>
              <strong>{status?.referenceStaging.label ?? "Automatic secure tunnel"}</strong>
              <Badge tone={status?.referenceStaging.readiness === "ready" ? "good" : status?.referenceStaging.readiness === "on-demand" ? "warn" : "neutral"}>
                {status?.referenceStaging.readiness === "ready"
                  ? <><CheckCircle2 size={11} /> Ready</>
                  : status?.referenceStaging.readiness === "on-demand"
                    ? "Starts on demand"
                    : "Unavailable"}
              </Badge>
            </div>
            <div><span>Desktop project folder</span><strong>Not mounted</strong><Badge tone="neutral">Native build</Badge></div>
          </div>
          <div className="info-strip">
            <LockKeyhole size={15} />
            {status?.referenceStaging.detail ?? "Reference files stay local unless a Seedance generation explicitly attaches them."}
          </div>
        </section>
      </div>
    </Modal>
  );
}

export default function App() {
  const { document, hydrated } = useWorkspace();
  const [navigation, setNavigation] = useState<NavigationTarget>({ screen: "library" });
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (!hydrated) {
    return <div className="boot-screen"><span><Clapperboard size={25} /></span><strong>Opening studio…</strong></div>;
  }

  const showId = navigation.screen === "library" ? undefined : navigation.showId;
  const show = document.shows.find((candidate) => candidate.id === showId);

  return (
    <>
      {show ? (
        <ShowShell
          show={show}
          navigation={navigation}
          onNavigate={setNavigation}
          onBack={() => setNavigation({ screen: "library" })}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : (
        <LandingPage
          onOpenShow={(id) => setNavigation({ screen: "config", showId: id })}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}
      <SettingsModal open={settingsOpen} onOpenChange={setSettingsOpen} />
    </>
  );
}
