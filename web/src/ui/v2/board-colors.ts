// The Tarefas board's column colors as page-v2.html @7d69dd2 has them (`KB_DEFAULT_COLUMNS` and the red of "Precisa
// de ação" / "Sem coluna"). They are data, not theme: a column's color is a person's pick in the column editor (an
// `<input type="color">`, which only takes hex) and is stored in the board.columns pref, so they stay hex here with
// the vendored V2 instead of becoming tokens.
export const BOARD_COLORS = {
  queue: '#8A8FA3',
  work: '#22C58B',
  ship: '#8B6CF0',
  round: '#F0A030',
  open: '#4F7BFF',
  approval: '#14B8A6',
  approved: '#6366F1',
  alert: '#E5484D',
} as const
