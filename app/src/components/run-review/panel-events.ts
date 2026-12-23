/** Escape puts the form away. The panel around it hears the key first and would close with everything that was typed. */
export const keepWhileEditing = (event: { preventDefault: () => void }) => { if (document.activeElement?.closest("form.run-review-create")) event.preventDefault(); };
/** The panel itself, so that its title is read first, whatever is already on the screen. */
export const focusPanel = (event: Event): void => { event.preventDefault(); if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus(); };
