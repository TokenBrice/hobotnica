import { createContext } from "react";

// The same condition as workspace inertness. A mounted timeline under a drawer is not visible work.
export const ReadingSuspended = createContext(false);
