import { describe, expect, it } from 'vitest'
import { ADMIN_HOME, adminMayOpen, homePathFor, isAdmin } from './roles'

describe('ADMIN only runs the system', () => {
  it('lands on the user page; everyone else on the dashboard', () => {
    expect(homePathFor({ code: 'ADMIN' })).toBe(ADMIN_HOME)
    expect(ADMIN_HOME).toBe('/users')
    for (const code of ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST']) {
      expect(homePathFor({ code })).toBe('/dashboard')
      expect(isAdmin({ code })).toBe(false)
    }
  })

  it('opens the administration pages and its own settings only', () => {
    for (const path of ['/users', '/organizations', '/organizations/1/departments', '/organizations/1/departments/2', '/connectors', '/ingest-monitor', '/settings']) {
      expect(adminMayOpen(path), path).toBe(true)
    }
    for (const path of ['/dashboard', '/commune-reports', '/office-documents', '/discarded-tasks', '/performance', '/assignments', '/reports', '/late-assignments', '/my-department', '/usersx']) {
      expect(adminMayOpen(path), path).toBe(false)
    }
  })
})
