import AgentContractSection from '@/features/routing/sections/AgentContractSection';

// The Agent Contract editor for people whose role grants agent contract access. Operators also
// reach it from Task Routing; the API decides which workflow types each person may view or edit.
export default function AgentContractsPage() {
  return (
    <div className="p-4 sm:p-6">
      <AgentContractSection />
    </div>
  );
}
