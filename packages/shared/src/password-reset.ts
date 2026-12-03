export type PasswordResetRequestInput = {
  email: string;
};

export type PasswordResetRequestResponse = {
  message: string;
};

export type PasswordResetValidateInput = {
  token: string;
};

export type PasswordResetValidateResponse = {
  valid: true;
};

export type PasswordResetConfirmInput = {
  token: string;
  newPassword: string;
};

export type PasswordResetConfirmResponse = {
  message: string;
};
