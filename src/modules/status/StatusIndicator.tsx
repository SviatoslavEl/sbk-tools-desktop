import { useEffect, useState } from "react";
import { activityEvent, unreadErrors } from "../../lib/activity";
export function StatusIndicator() {
  const count = () => unreadErrors().length;
  const [errors, setErrors] = useState(count);
  useEffect(() => { const update = () => setErrors(count()); window.addEventListener(activityEvent, update); update(); return () => window.removeEventListener(activityEvent, update); }, []);
  return errors > 0 ? <span className="status-error-count" aria-label={`Непрочитанных ошибок: ${errors}`} title="Новые ошибки в центре состояния">{errors}</span> : null;
}
