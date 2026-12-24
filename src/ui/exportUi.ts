import { create } from 'zustand';

export const useExp = create<{ open: boolean }>(() => ({ open: false }));
export const openExport = () => {
  useExp.setState({ open: true });
};
