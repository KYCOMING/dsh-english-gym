import React from 'react'

const { useLayoutEffect, useEffect } = React

/**
 * Isomorphic layout effect hook — falls back to useEffect in non-DOM test environments.
 */
export const useIsoLayoutEffect = typeof window !== 'undefined' && useLayoutEffect
  ? useLayoutEffect
  : useEffect
