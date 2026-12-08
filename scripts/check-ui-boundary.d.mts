export interface UiBoundaryViolation {
  rule: string;
  file: string;
  line: number;
  target: string;
  chain: string[];
}

export interface UiBoundaryResult {
  scannedUiFiles: number;
  violations: UiBoundaryViolation[];
}

export function checkUiBoundary(root: string): UiBoundaryResult;
