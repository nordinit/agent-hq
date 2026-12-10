import styles from './AgentHqLogo.module.css';

export default function AgentHqLogo({ compact = false }: { compact?: boolean }) {
  return <span role="img" aria-label="Agent HQ" className={compact ? styles.mark : styles.wordmark} />;
}
