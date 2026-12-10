import { createContext, useContext } from 'react';

export type Connections = {
  username: string;
  role?: 'operator' | 'designer';
  dorisConfigured: boolean;
  meta: 'checking' | 'authorized' | 'unauthorized' | 'unavailable';
  ownerId?: string;
  checkedAt?: string;
  checking: boolean;
  diagnostic?: string;
  reason?: string;
  refresh: () => void;
};
export const AuthorizationContext = createContext<Connections>({
  username: '',
  dorisConfigured: false,
  meta: 'checking',
  checking: true,
  refresh: () => {},
});
export const useAuthorization = () => useContext(AuthorizationContext);
