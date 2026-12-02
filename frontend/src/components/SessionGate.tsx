import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, InlineLoading, InlineNotification, PasswordInput } from '@carbon/react'
import { ApiError, getAccessKey, getSession, setAccessKey } from '../services/api'
import type { Session } from '../types/face'

export interface SessionControls {
  logout: () => Promise<void>
  authenticateAdmin: (adminKey: string) => Promise<void>
  hasStoredKey: boolean
  adminPromptNotice: string | null
  clearAdminPromptNotice: () => void
}

export function SessionGate({
  children,
}: {
  children: (session: Session, controls: SessionControls) => React.ReactNode
}) {
  const [session, setSession] = useState<Session | null>(null)
  const [hasStoredKey, setHasStoredKey] = useState(() => !!getAccessKey())
  const [adminPromptNotice, setAdminPromptNotice] = useState<string | null>(null)
  const [checking, setChecking] = useState(true)
  const [key, setKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)

  const refreshSession = useCallback(async (expiredMessage?: string) => {
    try {
      const next = await getSession()
      setSession(next)
      setError(null)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setSession(null)
        setError(expiredMessage ?? null)
      } else {
        setError(err instanceof Error ? err.message : 'Chưa thể kết nối máy chủ.')
      }
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const init = async () => {
      try {
        const next = await getSession(controller.signal)
        if (!controller.signal.aborted) {
          setSession(next)
          setError(null)
        }
      } catch (err) {
        if (controller.signal.aborted) return
        if (err instanceof ApiError && err.status === 401) {
          // Drop a stale/rotated key from sessionStorage and re-check whether local kiosk mode is open.
          if (getAccessKey()) {
            setAccessKey('')
            setHasStoredKey(false)
            try {
              const fallback = await getSession(controller.signal)
              if (!controller.signal.aborted) {
                setSession(fallback)
                setError(null)
                setAdminPromptNotice('Phiên quản trị trước đó đã hết hiệu lực. Nhấn Đăng nhập quản trị để mở lại quyền quản trị.')
                return
              }
            } catch (retryErr) {
              if (controller.signal.aborted) return
              if (!(retryErr instanceof ApiError && retryErr.status === 401)) {
                setError(retryErr instanceof Error ? retryErr.message : 'Chưa thể kết nối máy chủ.')
                return
              }
              setError('Phiên truy cập trước đó đã hết hiệu lực. Nhập lại mã truy cập.')
            }
          }
          setSession(null)
        } else {
          setError(err instanceof Error ? err.message : 'Chưa thể kết nối máy chủ.')
        }
      } finally {
        if (!controller.signal.aborted) setChecking(false)
      }
    }
    void init()

    const expired = () => {
      setAccessKey('')
      setHasStoredKey(false)
      void refreshSession('Phiên truy cập đã hết hiệu lực. Nhập lại mã truy cập.')
    }
    const adminRequired = () => {
      setAccessKey('')
      setHasStoredKey(false)
      setAdminPromptNotice('Cần đăng nhập quản trị để xem danh sách nhân sự và toàn bộ lịch sử chấm công.')
      void refreshSession('Cần đăng nhập quản trị để tiếp tục.')
    }
    window.addEventListener('attendly:authentication-required', expired)
    window.addEventListener('attendly:admin-required', adminRequired)
    return () => {
      controller.abort()
      controllerRef.current?.abort()
      window.removeEventListener('attendly:authentication-required', expired)
      window.removeEventListener('attendly:admin-required', adminRequired)
    }
  }, [refreshSession])

  const login = async (event: React.FormEvent) => {
    event.preventDefault()
    if (checking) return
    const trimmed = key.trim()
    if (!trimmed) {
      setError('Nhập mã truy cập để tiếp tục.')
      return
    }
    setChecking(true)
    setError(null)
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    try {
      const next = await getSession(controller.signal, trimmed)
      if (controller.signal.aborted) return
      setAccessKey(trimmed)
      setHasStoredKey(true)
      setAdminPromptNotice(null)
      setSession(next)
      setKey('')
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : 'Chưa thể truy cập.')
      }
    } finally {
      if (!controller.signal.aborted) setChecking(false)
    }
  }

  const logout = useCallback(async () => {
    setAccessKey('')
    setHasStoredKey(false)
    setAdminPromptNotice(null)
    await refreshSession()
  }, [refreshSession])

  const authenticateAdmin = useCallback(async (adminKey: string) => {
    const trimmed = adminKey.trim()
    if (!trimmed) throw new Error('Nhập mã quản trị để tiếp tục.')
    const next = await getSession(undefined, trimmed)
    if (next.role !== 'admin') throw new Error('Mã này không có quyền quản trị.')
    setAccessKey(trimmed)
    setHasStoredKey(true)
    setAdminPromptNotice(null)
    setSession(next)
  }, [])

  const clearAdminPromptNotice = useCallback(() => setAdminPromptNotice(null), [])

  if (session) {
    return children(session, { logout, authenticateAdmin, hasStoredKey, adminPromptNotice, clearAdminPromptNotice })
  }

  return (
    <main className="session-gate">
      <form onSubmit={event => void login(event)}>
        <img className="login-logo" src="/brand-viet-nhat.jpg" alt="Việt Nhật IPT" />
        <h1>Truy cập trạm chấm công</h1>
        <p>Nhập mã trạm hoặc mã quản trị do người vận hành cung cấp.</p>
        <PasswordInput
          id="access-key"
          labelText="Mã truy cập"
          value={key}
          autoComplete="off"
          disabled={checking}
          onChange={event => setKey(event.target.value)}
          hidePasswordLabel="Ẩn mã truy cập"
          showPasswordLabel="Hiện mã truy cập"
        />
        {error ? <InlineNotification kind="error" title="Chưa thể truy cập" subtitle={error} hideCloseButton lowContrast /> : null}
        <Button type="submit" disabled={checking}>{checking ? 'Đang kết nối…' : 'Tiếp tục'}</Button>
        {checking ? <InlineLoading description="Đang kiểm tra kết nối" /> : null}
      </form>
    </main>
  )
}
