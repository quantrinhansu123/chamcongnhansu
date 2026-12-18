import { useEffect, useRef, useState } from 'react'
import {
  Breadcrumb, BreadcrumbItem, Button, Column, Content, Grid, Header, HeaderGlobalBar,
  HeaderMenuButton, HeaderMenuItem, HeaderNavigation, InlineNotification, Modal, PasswordInput,
  SideNav, SideNavItems, SideNavLink, SkipToContent,
} from '@carbon/react'
import { ArrowLeft, Locked, Logout } from '@carbon/icons-react'
import { AttendanceTab } from './components/AttendanceTab'
import { AttendanceRecordsList } from './components/AttendanceRecordsList'
import { PersonnelList } from './components/PersonnelList'
import { EnrollmentTab } from './components/EnrollmentTab'
import { SessionGate, type SessionControls } from './components/SessionGate'
import type { EmployeeAttendance, Session } from './types/face'
import './App.css'

type ActiveTab = 'enrollment' | 'attendance' | 'records' | 'personnel'
const ADMIN_TABS: ActiveTab[] = ['attendance', 'records', 'enrollment', 'personnel']
const TAB_PATHS: Record<ActiveTab, string> = {
  attendance: '/cham_cong',
  records: '/danh_sach_cham_cong',
  enrollment: '/dang_ky_nhan_vien',
  personnel: '/danh_sach_nhan_su',
}
const ADMIN_PATH = '/quan_tri'

const readPath = () => window.location.pathname.replace(/\/+$/, '') || '/'

const TITLES: Record<ActiveTab, string> = {
  attendance: 'Chấm công',
  records: 'Danh sách chấm công',
  enrollment: 'Đăng ký nhân viên',
  personnel: 'Danh sách nhân sự',
}
const INTROS: Record<ActiveTab, string> = {
  attendance: 'Camera luôn bật tự động nhận diện khuôn mặt; chi tiết chấm công hiện ngay bên phải để xác nhận vào/ra.',
  records: 'Xem toàn bộ các lượt chấm công đã lưu theo ngày.',
  enrollment: 'Thêm hồ sơ khuôn mặt để nhân viên bắt đầu chấm công.',
  personnel: 'Nhân viên đã đăng ký trong hệ thống.',
}

function App() {
  return (
    <SessionGate>
      {(session, controls) => <Workspace session={session} controls={controls} />}
    </SessionGate>
  )
}

function Workspace({ session, controls }: { session: Session; controls: SessionControls }) {
  const [path, setPath] = useState(readPath)
  const [menuOpen, setMenuOpen] = useState(false)
  const [editing, setEditing] = useState<EmployeeAttendance | null>(null)
  const [adminModalOpen, setAdminModalOpen] = useState(false)
  const [adminKey, setAdminKey] = useState('')
  const [adminError, setAdminError] = useState('')
  const [adminBusy, setAdminBusy] = useState(false)
  const adminTriggerRef = useRef<HTMLElement | null>(null)
  const isAdmin = session.role === 'admin'
  const adminHome = isAdmin && path === ADMIN_PATH
  const requestedTab = ADMIN_TABS.find(tab => TAB_PATHS[tab] === path)
  const effectiveTab: ActiveTab = adminHome ? 'records' : isAdmin ? requestedTab ?? 'attendance' : 'attendance'
  const effectivePath = adminHome ? ADMIN_PATH : TAB_PATHS[effectiveTab]
  const visibleTabs = adminHome ? ADMIN_TABS : [effectiveTab]
  const title = TITLES[effectiveTab]

  useEffect(() => {
    if (window.location.pathname !== effectivePath) {
      window.history.replaceState(null, '', `${effectivePath}${window.location.search}${window.location.hash}`)
    }
  }, [effectivePath, path])

  useEffect(() => {
    const onPopState = () => {
      setPath(readPath())
      setMenuOpen(false)
      setEditing(null)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    if (!menuOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menuOpen])

  const navigateTo = (nextPath: string, employee: EmployeeAttendance | null = null) => {
    if (window.location.pathname !== nextPath) window.history.pushState(null, '', nextPath)
    setPath(nextPath)
    setMenuOpen(false)
    setEditing(employee)
  }

  const navigate = (tab: ActiveTab) => navigateTo(TAB_PATHS[tab])

  const openAdminModal = () => {
    setMenuOpen(false)
    setAdminKey('')
    setAdminError('')
    setAdminModalOpen(true)
  }

  const closeAdminModal = () => {
    if (adminBusy) return
    setAdminModalOpen(false)
    setAdminKey('')
    setAdminError('')
  }

  const submitAdminLogin = async () => {
    if (adminBusy) return
    setAdminBusy(true)
    setAdminError('')
    try {
      await controls.authenticateAdmin(adminKey)
      setAdminModalOpen(false)
      setAdminKey('')
      navigateTo(ADMIN_PATH)
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : 'Không thể xác thực quyền quản trị.')
    } finally {
      setAdminBusy(false)
    }
  }

  const handleLogout = async () => {
    navigate('attendance')
    await controls.logout()
  }

  return (
    <div className="app-shell">
      <Header aria-label="Việt Nhật IPT" className="app-header">
        <SkipToContent href="#main-content">Đến nội dung chính</SkipToContent>
        {adminHome ? (
          <HeaderMenuButton
            aria-label={menuOpen ? 'Đóng menu' : 'Mở menu'}
            isActive={menuOpen}
            onClick={() => setMenuOpen(open => !open)}
          />
        ) : null}
        <div className="header-brand">
          <img className="header-logo" src="/brand-viet-nhat.jpg" alt="Việt Nhật IPT" />
        </div>
        {isAdmin ? (
          <HeaderNavigation aria-label="Điều hướng chính">
            {visibleTabs.map(tab => (
              <HeaderMenuItem
                key={tab}
                href={TAB_PATHS[tab]}
                isActive={effectiveTab === tab}
                isCurrentPage={effectiveTab === tab}
                aria-current={effectiveTab === tab ? 'page' : undefined}
                onClick={event => {
                  event.preventDefault()
                  navigate(tab)
                }}
              >
                {TITLES[tab]}
              </HeaderMenuItem>
            ))}
          </HeaderNavigation>
        ) : null}
        <HeaderGlobalBar className="header-global-bar">
          <span className="header-timezone">Giờ Việt Nam · UTC+7</span>
          {isAdmin && !adminHome ? (
            <Button kind="ghost" size="sm" type="button" onClick={() => navigateTo(ADMIN_PATH)}>
              Khu vực quản trị
            </Button>
          ) : null}
          {session.authentication_required ? (
            !isAdmin ? (
              <Button
                ref={element => { adminTriggerRef.current = element }}
                kind="ghost"
                size="sm"
                type="button"
                className="header-admin-button"
                renderIcon={Locked}
                onClick={openAdminModal}
              >
                Đăng nhập quản trị
              </Button>
            ) : (
              <Button
                kind="ghost"
                size="sm"
                type="button"
                className="header-logout-button"
                renderIcon={Logout}
                aria-label="Đăng xuất quản trị"
                onClick={() => void handleLogout()}
              >
                <span>
                  Đăng xuất<span className="header-logout-suffix"> quản trị</span>
                </span>
              </Button>
            )
          ) : null}
        </HeaderGlobalBar>
        {adminHome ? (
          <SideNav
            aria-label="Điều hướng chính"
            isPersistent={false}
            expanded={menuOpen}
            onToggle={() => setMenuOpen(false)}
            onOverlayClick={() => setMenuOpen(false)}
            onSideNavBlur={() => setMenuOpen(false)}
            className="app-sidebar"
          >
            <SideNavItems>
              {ADMIN_TABS.map(tab => (
                <SideNavLink
                  key={tab}
                  as="button"
                  type="button"
                  tabIndex={0}
                  aria-current={effectiveTab === tab ? 'page' : undefined}
                  isActive={effectiveTab === tab}
                  onClick={() => navigate(tab)}
                >
                  {TITLES[tab]}
                </SideNavLink>
              ))}
            </SideNavItems>
            <div className="sidebar-note">
              <strong>Chế độ quản trị</strong>
              <p>Đang mở đầy đủ chức năng quản trị.</p>
              <span>Múi giờ Việt Nam · UTC+7</span>
            </div>
          </SideNav>
        ) : null}
      </Header>

      <Content id="main-content" className="main-content" tabIndex={-1}>
        <Grid fullWidth className="page-grid">
          <Column sm={4} md={8} lg={16}>
            {effectiveTab === 'attendance' ? (
              <div className="attendance-page-head">
                <h1 id="page-title">{title}</h1>
                <div className="attendance-page-meta">
                  <span className="page-label">Việt Nhật IPT / Nhân sự</span>
                </div>
              </div>
            ) : (
              <>
                <div className="admin-back-bar">
                  <Button
                    kind="ghost"
                    size="sm"
                    type="button"
                    className="admin-back-button"
                    renderIcon={ArrowLeft}
                    onClick={() => navigate('attendance')}
                  >
                    Trở lại chấm công
                  </Button>
                  <Breadcrumb noTrailingSlash aria-label="Đường dẫn">
                    <BreadcrumbItem>Không gian làm việc</BreadcrumbItem>
                    <BreadcrumbItem isCurrentPage>{title}</BreadcrumbItem>
                  </Breadcrumb>
                </div>
                <section className="intro" aria-labelledby="page-title">
                  <div>
                    <h1 id="page-title">{title}</h1>
                    <p className="intro-copy">{INTROS[effectiveTab]}</p>
                  </div>
                  <span className="page-label">Việt Nhật IPT / Nhân sự</span>
                </section>
              </>
            )}
            <div className="workspace">
              {!isAdmin && controls.adminPromptNotice ? (
                <div className="admin-notice-banner">
                  <InlineNotification
                    kind="info"
                    role="status"
                    title="Cần quyền quản trị"
                    subtitle={controls.adminPromptNotice}
                    onCloseButtonClick={controls.clearAdminPromptNotice}
                    lowContrast
                  />
                  {session.authentication_required ? (
                    <Button kind="primary" size="sm" type="button" onClick={openAdminModal}>
                      Đăng nhập quản trị
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {isAdmin && effectiveTab === 'enrollment' ? (
                <EnrollmentTab employee={editing} onEnrolled={() => navigate('attendance')} />
              ) : isAdmin && effectiveTab === 'records' ? (
                <AttendanceRecordsList canChooseDates />
              ) : isAdmin && effectiveTab === 'personnel' ? (
                <PersonnelList
                  onReenroll={employee => navigateTo(TAB_PATHS.enrollment, employee)}
                  onRequestAdminLogin={session.authentication_required ? openAdminModal : undefined}
                />
              ) : (
                <AttendanceTab key={session.role} onEnroll={isAdmin ? () => navigate('enrollment') : undefined} />
              )}
            </div>
            <footer className="app-footer">
              <span>Xác minh khuôn mặt thật trước khi ghi công.</span>
              <span>Giờ chấm công được ghi từ máy chủ.</span>
              {!isAdmin && session.authentication_required && controls.hasStoredKey ? (
                <Button kind="ghost" size="sm" type="button" className="footer-lock-button" onClick={() => void handleLogout()}>
                  Khóa phiên truy cập
                </Button>
              ) : null}
            </footer>
          </Column>
        </Grid>
      </Content>

      <Modal
        open={adminModalOpen}
        modalHeading="Đăng nhập quản trị"
        closeButtonLabel="Đóng"
        primaryButtonText={adminBusy ? 'Đang xác thực…' : 'Đăng nhập'}
        secondaryButtonText="Hủy"
        primaryButtonDisabled={adminBusy || !adminKey.trim()}
        launcherButtonRef={adminTriggerRef}
        selectorPrimaryFocus="#admin-access-key"
        onRequestClose={closeAdminModal}
        onRequestSubmit={() => void submitAdminLogin()}
        size="sm"
      >
        <form
          className="admin-login-form"
          onSubmit={event => {
            event.preventDefault()
            void submitAdminLogin()
          }}
        >
          <p>Nhập mã quản trị từ cấu hình máy chủ (<code>FACE_ADMIN_API_KEY</code>) để xem toàn bộ danh sách và quản lý nhân sự.</p>
          <PasswordInput
            id="admin-access-key"
            labelText="Mã quản trị"
            value={adminKey}
            autoComplete="off"
            disabled={adminBusy}
            onChange={event => setAdminKey(event.target.value)}
            hidePasswordLabel="Ẩn mã quản trị"
            showPasswordLabel="Hiện mã quản trị"
          />
          {adminError ? (
            <InlineNotification kind="error" role="alert" title="Chưa xác thực được" subtitle={adminError} hideCloseButton lowContrast />
          ) : null}
        </form>
      </Modal>
    </div>
  )
}

export default App
