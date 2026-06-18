import { useState, useEffect } from 'react';
import { fetchAuthSession } from 'aws-amplify/auth';

const useUserGroups = (): string[] => {
  const [groups, setGroups] = useState<string[]>([]);

  useEffect(() => {
    fetchAuthSession()
      .then((session) => {
        const payload = session.tokens?.idToken?.payload;
        const cognitoGroups = payload?.['cognito:groups'];
        if (Array.isArray(cognitoGroups)) {
          setGroups(cognitoGroups as string[]);
        }
      })
      .catch(() => {
        setGroups([]);
      });
  }, []);

  return groups;
};

export default useUserGroups;
