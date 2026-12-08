export interface ImageDescriptor {
  readonly name: string;
  readonly image: string;
  readonly dockerfile: string;
  readonly fixture: string;
}

export const image: ImageDescriptor;
