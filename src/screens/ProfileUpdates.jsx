import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import Icon from '../components/Icon'
import workersApi from '../services/workersApi'
import { getLocationLabel, getPrimaryProfession } from '../data/workerSystem'
import {
  acknowledgeProfileUpdatesInbox,
  correctionRequestedAt,
  correctionSubmittedAt,
  dispatchProfileUpdatesChanged,
  hasPendingProfileUpdate,
  hasResubmittedCorrectionStatus,
  needsSelfEditFreeze,
  SELF_EDIT_FREEZE_PATCH,
} from '../utils/profileUpdateNotifications'
import { useAuth } from '../context/authContextValue'

function toMillis(value) {
  if (!value) return 0
  if (typeof value === 'number') return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  if (typeof value.toDate === 'function') return value.toDate().getTime()
  if (typeof value.seconds === 'number') return value.seconds * 1000
  return 0
}

function formatDateTime(value) {
  const ms = toMillis(value)
  if (!ms) return 'Date not recorded'
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms))
}

function isToday(value) {
  const ms = toMillis(value)
  if (!ms) return false
  const date = new Date(ms)
  const now = new Date()
  return date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
}

function humanize(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (char) => char.toUpperCase())
}

function compactName(worker = {}) {
  return worker.name || worker.fullName || worker.displayName || worker.workerName || 'Serviceman'
}

function primaryProfession(worker = {}) {
  const profession = worker.primaryProfession || worker.profession || worker.service || worker.professionName
  if (typeof profession === 'string') return profession
  if (profession && typeof profession === 'object') return profession.profession || profession.name || profession.title || 'Profession not recorded'
  const first = Array.isArray(worker.professions) ? worker.professions[0] : null
  return first?.profession || first?.name || first?.title || 'Profession not recorded'
}

function versionRows(worker = {}) {
  return [
    worker.verificationVersions,
    worker.profileVersions,
    worker.versions,
    worker.versionHistory,
    worker.profileVersionHistory,
    worker.updateHistory,
  ].find(Array.isArray) || []
}

function latestVersion(worker = {}) {
  const rows = versionRows(worker)
  const fromRows = rows.reduce((max, row) => Math.max(max, Number(row.version || row.versionNumber || row.v || 0)), 0)
  return Math.max(fromRows, Number(worker.currentVersion || worker.version || worker.profileVersion || 1) || 1)
}

function correctionMeta(worker = {}) {
  if (worker.profileCorrectionRequest) return worker.profileCorrectionRequest
  if (worker.correctionRequest) return worker.correctionRequest
  const popup = worker.partnerAppPopup || {}
  return String(popup.type || popup.notificationType || '').toLowerCase() === 'profile_correction' ? popup : {}
}

function correctionFieldLabel(field) {
  if (typeof field === 'string') return humanize(field)
  if (!field || typeof field !== 'object') return ''
  return humanize(field.label || field.name || field.title || field.field || field.key || field.id)
}

function normalizeCorrectionKey(field) {
  const raw = typeof field === 'string'
    ? field
    : field?.key || field?.field || field?.id || field?.name || field?.label || ''
  const normalized = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
  const aliases = {
    fullname: 'name',
    name: 'name',
    phonenumber: 'phone',
    mobilenumber: 'phone',
    mobile: 'phone',
    phone: 'phone',
    primaryprofession: 'profession',
    professionname: 'profession',
    profession: 'profession',
    experienceyears: 'experience',
    yearsofexperience: 'experience',
    experience: 'experience',
    language: 'languages',
    languages: 'languages',
    profilephoto: 'image',
    profilepicture: 'image',
    photo: 'image',
    image: 'image',
    aadhaar: 'aadhaar',
    aadhar: 'aadhaar',
    pricing: 'pricing',
    price: 'pricing',
    services: 'services',
    service: 'services',
    location: 'location',
    address: 'location',
    documents: 'documents',
    professionmedia: 'professionMedia',
    workphotos: 'professionMedia',
  }
  return aliases[normalized] || raw
}

function comparableValue(value) {
  if (value === undefined || value === null || value === '') return ''
  if (Array.isArray(value)) {
    return value
      .map((item) => comparableValue(item))
      .filter((item) => item !== '')
      .sort()
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined && item !== null && item !== '')
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, comparableValue(item)]),
    )
  }
  return String(value).trim()
}

function hasChanged(previousValue, currentValue) {
  return JSON.stringify(comparableValue(previousValue)) !== JSON.stringify(comparableValue(currentValue))
}

function currentCorrectionValues(worker = {}) {
  const primary = getPrimaryProfession(worker) || {}
  return {
    name: worker.name || worker.fullName || worker.displayName || '',
    phone: worker.phone || worker.mobile || worker.phoneNumber || '',
    profession: primary.profession || worker.profession || worker.primaryProfession || worker.service || '',
    experience: primary.experienceYears ?? primary.yearsOfExperience ?? primary.experience_years ?? primary.experience ?? worker.experienceYears ?? worker.yearsOfExperience ?? worker.experience_years ?? worker.experience ?? '',
    languages: worker.languages || [],
    image: worker.image || worker.profilePhotoUrl || worker.profilePhotoURL || worker.profilePhoto || worker.photoUrl || '',
    aadhaar: worker.aadhaarUrl || worker.aadhaar || worker.aadhaarImage || worker.aadharUrl || worker.aadharImage || worker.documents?.find((doc) => /aadhaar|aadhar|adhaar|adhar/i.test(`${doc.key || ''} ${doc.name || ''} ${doc.fileName || ''}`)) || '',
    pricing: primary.price || worker.price || worker.basePrice || '',
    services: primary.services || worker.services || [],
    location: getLocationLabel(worker),
    documents: worker.documents || [],
    professionMedia: worker.professionMedia || worker.workPhotos || [],
  }
}

function documentLabel(document = {}, fallback = 'Uploaded') {
  if (!document || typeof document !== 'object') return fallback
  return document.name || document.fileName || document.label || document.key || document.type || fallback
}

function formatCorrectionDetailValue(key, value) {
  if (value === undefined || value === null || value === '') return 'Not provided'
  if (key === 'experience') return `${value} ${String(value).trim() === '1' ? 'year' : 'years'}`
  if (key === 'image') return value ? 'Profile photo uploaded' : 'Not provided'
  if (key === 'aadhaar') return typeof value === 'object' ? documentLabel(value, 'Aadhaar uploaded') : 'Aadhaar uploaded'
  if (Array.isArray(value)) {
    if (!value.length) return 'Not provided'
    return value.map((item) => {
      if (item && typeof item === 'object') return documentLabel(item, item.profession || item.name || item.title || 'Updated')
      return String(item || '').trim()
    }).filter(Boolean).join(', ')
  }
  if (typeof value === 'object') {
    return documentLabel(value, Object.entries(value)
      .filter(([, item]) => item !== undefined && item !== null && item !== '')
      .map(([itemKey, item]) => `${humanize(itemKey)}: ${Array.isArray(item) ? item.join(', ') : String(item)}`)
      .join(', ') || 'Updated')
  }
  return String(value)
}

function requestedCorrectionKeys(worker = {}) {
  const correction = correctionMeta(worker)
  const rows = versionRows(worker)
  const latest = rows
    .slice()
    .sort((a, b) => Number(b.version || b.versionNumber || 0) - Number(a.version || a.versionNumber || 0))[0] || {}
  const candidates = [
    worker.correctionFields,
    worker.correctionItems,
    worker.requestedCorrections,
    correction.fields,
    correction.items,
    correction.corrections,
    latest.requestedFields,
    latest.correctionFields,
  ]
  const fields = candidates.find((value) => Array.isArray(value) && value.length)
  if (fields) return fields.map(normalizeCorrectionKey).filter(Boolean)
  return Object.keys(worker.correctionFieldValues || correction.fieldValues || {})
}

function correctionDetails(worker = {}) {
  const correction = correctionMeta(worker)
  const previousValues = worker.correctionFieldValues || correction.fieldValues || {}
  const currentValues = currentCorrectionValues(worker)
  const requestedKeys = requestedCorrectionKeys(worker)
  const details = requestedKeys.map((key) => ({
    key,
    label: correctionFieldLabel(key),
    value: formatCorrectionDetailValue(key, currentValues[key]),
    changed: hasChanged(previousValues[key], currentValues[key]),
  })).filter((item) => item.label)

  if (details.length) return details

  const note = String(correction.message || correction.reason || '')
  const requestedFor = note.match(/Correction requested for:\s*(.+)$/i)?.[1]
  if (requestedFor && !Object.keys(previousValues).length) {
    return requestedFor.split(',').map((field) => {
      const key = normalizeCorrectionKey(field)
      return {
        key,
        label: correctionFieldLabel(key),
        value: formatCorrectionDetailValue(key, currentValues[key] || ''),
        changed: false,
      }
    }).filter((item) => item.label)
  }

  // Self-update (no admin correction request): show the fields the partner actually changed.
  const changed = [
    worker.changedFields,
    worker.pendingChangedFields,
    worker.lastResubmittedFields,
    worker.pendingChangedFieldKeys,
    worker.changedFieldKeys,
  ].find((value) => Array.isArray(value) && value.length) || []
  if (changed.length) {
    return changed.map((field) => {
      const key = normalizeCorrectionKey(field)
      return {
        key,
        label: correctionFieldLabel(field),
        value: formatCorrectionDetailValue(key, currentValues[key]),
        changed: true,
      }
    }).filter((item) => item.label && item.value && item.value !== 'Not provided')
  }
  return []
}

/** Fields the admin can send back for correction (keys the partner app understands). */
const CORRECTION_FIELD_OPTIONS = [
  ['name', 'Full name'],
  ['phone', 'Phone number'],
  ['email', 'Email'],
  ['image', 'Profile photo'],
  ['address', 'Home address'],
  ['areaName', 'Service area'],
  ['dateOfBirth', 'Date of birth'],
  ['profession', 'Profession'],
  ['services', 'Services'],
  ['description', 'Job description'],
  ['experienceRange', 'Experience'],
  ['minimalVisitCharge', 'Minimal visit charge'],
  ['media', 'Work photos / media'],
  ['documents', 'Certificates (uploads)'],
  ['aadharCard', 'Aadhaar card'],
  ['drivingLicense', 'Driving license'],
  ['rcBook', 'RC Book'],
]

function hasProfileUpdate(worker = {}) {
  // Show a worker here only once they have actually resubmitted corrections (the partner app sets
  // correctionStatus to 'Submitted'), or an approved worker edited their profile after review.
  // hasPendingProfileUpdate is the single shared source of truth, so this screen stays in exact
  // agreement with the Approval Queue and the sidebar badge. We must NOT fall back to timestamp
  // comparisons - those get tripped by the admin's own "Mark for Correction" write and would show
  // a worker who has not resubmitted anything in the app.
  return hasPendingProfileUpdate(worker)
}

function initials(name) {
  return String(name || 'S').split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase()
}

function shortRole(role = '') {
  const value = String(role || '').toLowerCase()
  if (value.includes('sub')) return 'Sub Admin'
  if (value.includes('super')) return 'Super Admin'
  if (value.includes('admin')) return 'Admin'
  return String(role || '').trim()
}

export default function ProfileUpdates() {
  const navigate = useNavigate()
  const { currentUser } = useAuth()
  const [workers, setWorkers] = useState([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [busyId, setBusyId] = useState('')
  // Mark-for-Correction popup state.
  const [correctionRow, setCorrectionRow] = useState(null)
  const [correctionFields, setCorrectionFields] = useState([])
  const [correctionNote, setCorrectionNote] = useState('')
  const [sendingCorrection, setSendingCorrection] = useState(false)

  function openCorrection(row, event) {
    if (event) event.stopPropagation()
    setCorrectionRow(row)
    // Seed with whatever the serviceman just changed, so the admin starts from the relevant set.
    const seed = (row.corrections || [])
      .map((item) => normalizeCorrectionKey(item.key))
      .filter((key) => CORRECTION_FIELD_OPTIONS.some(([optionKey]) => optionKey === key))
    setCorrectionFields([...new Set(seed)])
    setCorrectionNote('')
  }

  function toggleCorrectionField(key) {
    setCorrectionFields((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
  }

  async function sendCorrection() {
    if (!correctionRow || sendingCorrection) return
    if (!correctionFields.length) {
      window.alert('Select at least one field to send back for correction.')
      return
    }
    setSendingCorrection(true)
    try {
      await workersApi.requestCorrection(correctionRow.id, {
        items: correctionFields,
        correctionFields,
        note: correctionNote.trim() || `Correction requested for: ${correctionFields.map((key) => correctionFieldLabel(key)).join(', ')}`,
        correctionReason: correctionNote.trim(),
        requestedBy: currentUser?.name || currentUser?.displayName || currentUser?.username || 'Admin',
        requestedByRole: currentUser?.role || null,
      })
      dispatchProfileUpdatesChanged()
      setCorrectionRow(null)
      setCorrectionFields([])
      setCorrectionNote('')
      await load()
    } finally {
      setSendingCorrection(false)
    }
  }

  async function load() {
    setLoading(true)
    try {
      let rows = await workersApi.listWorkers()
      rows = Array.isArray(rows) ? rows : []
      // Freeze brand-new self-edits (approved -> under review) so the change is not live until an
      // admin accepts it. Only workers not already frozen/pending are touched, so this runs once each.
      const toFreeze = rows.filter(needsSelfEditFreeze)
      if (toFreeze.length) {
        await Promise.all(toFreeze.map((worker) => workersApi
          .updateWorker(worker.id, { ...SELF_EDIT_FREEZE_PATCH, profileEditFrozenAt: new Date().toISOString() })
          .catch(() => null)))
        dispatchProfileUpdatesChanged()
        rows = await workersApi.listWorkers()
        rows = Array.isArray(rows) ? rows : []
      }
      setWorkers(rows)
    } finally {
      setLoading(false)
    }
  }

  async function handleAccept(id, event) {
    if (event) event.stopPropagation()
    if (!id || busyId) return
    setBusyId(id)
    try {
      await workersApi.approveWorker(id, {
        note: 'Profile update approved from Profile Updates',
        approvedBy: currentUser?.name || currentUser?.displayName || currentUser?.username || 'Admin',
        approvedById: currentUser?.id || null,
        approvedByRole: currentUser?.role || null,
      })
      dispatchProfileUpdatesChanged()
      await load()
    } finally {
      setBusyId('')
    }
  }

  async function handleReject(id, event) {
    if (event) event.stopPropagation()
    if (!id || busyId) return
    setBusyId(id)
    try {
      // Rejecting a profile change sends it back for correction: the serviceman must review and
      // resubmit, and the account stays frozen (not live) until they do and an admin approves.
      await workersApi.requestCorrection(id, {
        items: [],
        correctionFields: [],
        note: 'Your recent profile changes were not approved. Please review and resubmit your profile.',
      })
      dispatchProfileUpdatesChanged()
      await load()
    } finally {
      setBusyId('')
    }
  }

  useEffect(() => {
    acknowledgeProfileUpdatesInbox()
    load()
  }, [])

  const updates = useMemo(() => workers
    .filter(hasProfileUpdate)
    .map((worker) => {
      const name = compactName(worker)
      const meta = correctionMeta(worker)
      const updateType = hasResubmittedCorrectionStatus(worker) ? 'correction' : 'self'
      return {
        id: worker.id || worker.uid || worker.authId,
        name,
        avatar: typeof worker.profilePhoto === 'string' ? worker.profilePhoto : '',
        profession: primaryProfession(worker),
        submittedAt: correctionSubmittedAt(worker),
        requestedAt: correctionRequestedAt(worker),
        version: latestVersion(worker),
        corrections: correctionDetails(worker),
        status: worker.approvalStatus || worker.correctionStatus || worker.profileReviewStatus || 'Submitted',
        updateType,
        requestedByName: worker.correctionRequestedBy || meta.requestedBy || '',
        requestedByRole: worker.correctionRequestedByRole || meta.requestedByRole || '',
      }
    })
    .sort((a, b) => toMillis(b.submittedAt) - toMillis(a.submittedAt)), [workers])

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase()
    if (!term) return updates
    return updates.filter((row) => [
      row.name,
      row.profession,
      row.status,
      ...row.corrections.flatMap((item) => [item.label, item.value]),
    ].some((value) => String(value || '').toLowerCase().includes(term)))
  }, [updates, query])

  const todayCount = updates.filter((row) => isToday(row.submittedAt)).length

  return (
    <div className="space-y-4">
      <section className="rounded-3xl border border-[var(--border-main)] bg-[var(--card-bg)] p-5 shadow-[var(--shadow-soft)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-[var(--text-muted)]">People / Notifications</p>
            <h1 className="mt-2 text-3xl font-extrabold text-[var(--text-main)]">Profile Updates</h1>
            <p className="mt-2 text-sm text-[var(--text-muted)]">Servicemen who resubmitted requested corrections or updated their own profile. Changes stay frozen until you accept them.</p>
          </div>
          <button
            type="button"
            onClick={load}
            className="rounded-xl border border-[var(--border-main)] bg-[var(--bg-main)] px-4 py-2 text-sm font-bold text-[var(--text-main)] transition hover:border-[var(--brand-500)]"
          >
            Refresh
          </button>
        </div>
      </section>

      <section className="grid gap-3 md:grid-cols-3">
        {[
          ['Total Updates', updates.length, 'Profiles ready for admin review'],
          ['Updated Today', todayCount, 'New correction submissions today'],
          ['Pending Review', updates.filter((row) => !String(row.status).toLowerCase().includes('approved')).length, 'Correction updates awaiting action'],
        ].map(([label, value, helper]) => (
          <div key={label} className="rounded-2xl border border-[var(--border-main)] bg-[var(--card-bg)] p-4 shadow-[var(--shadow-soft)]">
            <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">{label}</p>
            <p className="mt-2 text-3xl font-black text-[var(--text-main)]">{value}</p>
            <p className="mt-1 text-sm text-[var(--text-muted)]">{helper}</p>
          </div>
        ))}
      </section>

      <section className="rounded-3xl border border-[var(--border-main)] bg-[var(--card-bg)] shadow-[var(--shadow-soft)]">
        <div className="flex flex-col gap-3 border-b border-[var(--border-main)] p-4 md:flex-row md:items-center md:justify-between">
          <div>
            <h2 className="text-lg font-extrabold text-[var(--text-main)]">Correction Update Inbox</h2>
            <p className="text-sm text-[var(--text-muted)]">{filtered.length} of {updates.length} profile update records shown</p>
          </div>
          <div className="relative w-full md:max-w-md">
            <Icon n="search" sz={16} cl="var(--text-muted)" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search serviceman, profession, or correction..."
              className="w-full rounded-xl border border-[var(--border-main)] bg-[var(--bg-main)] py-2.5 pl-10 pr-4 text-sm font-semibold text-[var(--text-main)] outline-none transition focus:border-[var(--brand-500)]"
            />
          </div>
        </div>

        {loading ? (
          <div className="grid min-h-[260px] place-items-center p-8 text-center">
            <div>
              <div className="mx-auto h-10 w-10 animate-spin rounded-full border-2 border-[var(--border-main)] border-t-[var(--brand-500)]" />
              <p className="mt-4 font-bold text-[var(--text-main)]">Loading profile updates</p>
            </div>
          </div>
        ) : filtered.length ? (
          <div className="divide-y divide-[var(--border-main)]">
            {filtered.map((row) => {
              const isCorrection = row.updateType === 'correction'
              const requesterLabel = [shortRole(row.requestedByRole), row.requestedByName].filter(Boolean).join(' · ')
              const tagText = isCorrection
                ? `Correction by ${requesterLabel || 'Admin'}`
                : 'Self update'
              const message = isCorrection
                ? `${row.name} resubmitted the corrections requested by ${shortRole(row.requestedByRole) || 'the admin'}.`
                : `${row.name} updated their own profile. Frozen until you accept the change.`
              const busy = busyId === row.id
              return (
                <div
                  key={row.id}
                  className="p-4 transition hover:bg-[color-mix(in_srgb,var(--brand-500)_6%,transparent)]"
                >
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => navigate(`/workers/${row.id}`)}
                    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); navigate(`/workers/${row.id}`) } }}
                    className="cursor-pointer text-left outline-none"
                  >
                    <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                      <div className="flex min-w-0 gap-3">
                        <div className="h-12 w-12 shrink-0 overflow-hidden rounded-2xl border border-[var(--border-main)] bg-[var(--bg-main)]">
                          {row.avatar ? (
                            <img src={row.avatar} alt={row.name} className="h-full w-full object-cover" loading="lazy" />
                          ) : (
                            <div className="grid h-full w-full place-items-center text-sm font-black text-[var(--brand-500)]">{initials(row.name)}</div>
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-extrabold text-[var(--text-main)]">{row.name}</h3>
                            <span className="rounded-full bg-[color-mix(in_srgb,var(--brand-500)_16%,transparent)] px-2.5 py-1 text-[11px] font-black uppercase tracking-wide text-[var(--brand-500)]">
                              Version {row.version}
                            </span>
                            <span className={`rounded-full px-2.5 py-1 text-[11px] font-black uppercase tracking-wide ${
                              isCorrection
                                ? 'bg-[color-mix(in_srgb,#f59e0b_18%,transparent)] text-[#b45309]'
                                : 'bg-[color-mix(in_srgb,#0ea5e9_18%,transparent)] text-[#0369a1]'
                            }`}>
                              {tagText}
                            </span>
                          </div>
                          <p className="mt-1 text-sm text-[var(--text-muted)]">{row.profession}</p>
                          <p className="mt-2 text-sm font-semibold text-[var(--text-main)]">{message}</p>
                        </div>
                      </div>
                      <div className="shrink-0 text-left lg:text-right">
                        <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--text-muted)]">Updated</p>
                        <p className="text-sm font-bold text-[var(--text-main)]">{formatDateTime(row.submittedAt)}</p>
                        {toMillis(row.requestedAt) > 0 && <p className="mt-1 text-xs text-[var(--text-muted)]">Requested {formatDateTime(row.requestedAt)}</p>}
                      </div>
                    </div>

                    <div className="mt-4 rounded-2xl border border-[var(--border-main)] bg-[var(--bg-main)] p-3">
                      <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--text-muted)]">Corrections Checklist</p>
                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        {(row.corrections.length ? row.corrections : [{ key: 'empty', label: 'No updated details recorded', value: 'Open the profile to review the latest submitted data.' }]).map((field) => (
                          <div key={`${row.id}-${field.key}-${field.label}`} className="rounded-xl border border-[var(--border-main)] bg-[var(--card-bg)] px-3 py-2">
                            <span className="block text-xs font-black uppercase tracking-[0.08em] text-[var(--text-muted)]">{field.label}</span>
                            <span className="mt-0.5 block break-words text-sm font-bold text-[var(--text-main)]">{field.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => navigate(`/workers/${row.id}`)}
                      className="rounded-xl border border-[var(--border-main)] bg-[var(--bg-main)] px-3 py-2 text-sm font-bold text-[var(--text-main)] transition hover:border-[var(--brand-500)]"
                    >
                      View full profile
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={(event) => openCorrection(row, event)}
                      className="rounded-xl border border-[var(--brand-500)] px-3 py-2 text-sm font-bold text-[var(--brand-500)] transition hover:bg-[color-mix(in_srgb,var(--brand-500)_12%,transparent)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Mark for Correction
                    </button>
                    <div className="ml-auto flex gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={(event) => handleReject(row.id, event)}
                        className="rounded-xl border border-[#ef4444] px-4 py-2 text-sm font-bold text-[#ef4444] transition hover:bg-[color-mix(in_srgb,#ef4444_12%,transparent)] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busy ? 'Working…' : 'Reject'}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={(event) => handleAccept(row.id, event)}
                        className="rounded-xl bg-[#10b981] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#059669] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busy ? 'Working…' : 'Accept'}
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="grid min-h-[280px] place-items-center p-8 text-center">
            <div className="max-w-md">
              <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl border border-[var(--border-main)] bg-[var(--bg-main)]">
                <Icon n="bell" sz={24} cl="var(--brand-500)" />
              </div>
              <p className="mt-4 text-lg font-extrabold text-[var(--text-main)]">No correction updates yet</p>
              <p className="mt-2 text-sm text-[var(--text-muted)]">When a serviceman resubmits requested corrections, that update will appear here.</p>
            </div>
          </div>
        )}
      </section>

      {correctionRow && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
          onClick={() => { if (!sendingCorrection) setCorrectionRow(null) }}
        >
          <div
            className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl border border-[var(--border-main)] bg-[var(--card-bg)] shadow-[var(--shadow-soft)]"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="border-b border-[var(--border-main)] p-5">
              <h3 className="text-lg font-extrabold text-[var(--text-main)]">Mark for Correction</h3>
              <p className="mt-1 text-sm text-[var(--text-muted)]">
                {correctionRow.name} — pick the fields to send back and add a note.
              </p>
            </div>

            <div className="overflow-y-auto p-5">
              <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--text-muted)]">Fields to correct</p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {CORRECTION_FIELD_OPTIONS.map(([key, label]) => {
                  const checked = correctionFields.includes(key)
                  return (
                    <label
                      key={key}
                      className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-sm font-semibold transition ${
                        checked
                          ? 'border-[var(--brand-500)] bg-[color-mix(in_srgb,var(--brand-500)_12%,transparent)] text-[var(--text-main)]'
                          : 'border-[var(--border-main)] bg-[var(--bg-main)] text-[var(--text-main)]'
                      }`}
                    >
                      <input type="checkbox" checked={checked} onChange={() => toggleCorrectionField(key)} />
                      <span>{label}</span>
                    </label>
                  )
                })}
              </div>

              <p className="mt-5 text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--text-muted)]">Note to partner (optional)</p>
              <textarea
                value={correctionNote}
                onChange={(event) => setCorrectionNote(event.target.value)}
                rows={3}
                placeholder="e.g. Your Aadhaar photo is blurry — please re-upload a clear copy."
                className="mt-2 w-full rounded-xl border border-[var(--border-main)] bg-[var(--bg-main)] p-3 text-sm font-semibold text-[var(--text-main)] outline-none transition focus:border-[var(--brand-500)]"
              />
              <p className="mt-2 text-xs text-[var(--text-muted)]">
                {correctionFields.length} field{correctionFields.length === 1 ? '' : 's'} selected. The partner is notified and their app reopens the correction screen.
              </p>
            </div>

            <div className="flex justify-end gap-2 border-t border-[var(--border-main)] p-5">
              <button
                type="button"
                disabled={sendingCorrection}
                onClick={() => setCorrectionRow(null)}
                className="rounded-xl border border-[var(--border-main)] bg-[var(--bg-main)] px-4 py-2 text-sm font-bold text-[var(--text-main)] transition hover:border-[var(--brand-500)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={sendingCorrection || !correctionFields.length}
                onClick={sendCorrection}
                className="rounded-xl bg-[var(--brand-500)] px-4 py-2 text-sm font-bold text-white transition hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sendingCorrection ? 'Sending…' : 'Send correction'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
