import { useQuery } from '@tanstack/react-query';
import { api } from '../api';

/** Whether storyboards and blockouts are offered; Settings switches it. */
export const useExperimental = () =>
  !!useQuery({ queryKey: ['llm'], queryFn: api.llmSettings }).data?.experimental;
