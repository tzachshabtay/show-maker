import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { fetchProviderStatus, type ProviderStatus } from "../platform/providers";

interface ProviderStatusContextValue {
  status?: ProviderStatus;
  loading: boolean;
  refresh: () => Promise<void>;
}

const ProviderStatusContext = createContext<ProviderStatusContextValue | null>(null);

export function ProviderStatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ProviderStatus>();
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await fetchProviderStatus());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    fetchProviderStatus(controller.signal)
      .then(setStatus)
      .catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError")) {
          throw error;
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  const value = useMemo(() => ({ status, loading, refresh }), [status, loading, refresh]);
  return <ProviderStatusContext.Provider value={value}>{children}</ProviderStatusContext.Provider>;
}

export function useProviderStatus() {
  const context = useContext(ProviderStatusContext);
  if (!context) throw new Error("useProviderStatus must be used inside ProviderStatusProvider");
  return context;
}
